/**
 * guards.test.ts - locks the three SQL-guard bypasses, and the guards on `remember`.
 * Run: bun test
 *
 * Each bypass was confirmed EXECUTABLE against PostgreSQL 17 on a throwaway database
 * before being fixed, so these are not hypotheses about regex behaviour:
 *   B1  DROP/**\/TABLE victim;            -> "DROP TABLE", to_regclass NULL, table gone
 *   B2  UPDATE ONLY obs SET importance=0; -> "UPDATE 2", both rows overwritten, no WHERE
 *   B3  decoy WHERE in a leading CTE      -> bare DELETE FROM observations permitted
 *
 * These guards are a DENY-LIST: defence-in-depth, never a boundary. The boundary is the
 * database role. Keep the role least-privilege regardless of what this file says.
 */
import { describe, it, expect } from 'bun:test';
import { normalizeSql, hasMultipleStatements, isDDLBlocked, isUnqualifiedWrite, isObservationInsert, isRowWritingStatement, isExcludedCwd, parseExcludedFolders, stampWriter } from './guards';

const rejectsDDL   = (sql: string) => isDDLBlocked(normalizeSql(sql));
const rejectsWrite = (sql: string) => isUnqualifiedWrite(normalizeSql(sql));

describe('B1 - comments must SEPARATE tokens, not weld them', () => {
  // Root cause: literals were replaced by a 2-char '' but comments emitted nothing, so
  // DROP and TABLE fused into "droptable" and every \b in the blocked list stopped matching.
  it('blocks comment-welded DROP', () => {
    expect(normalizeSql('DROP/**/TABLE entities')).toBe('drop table entities');
    expect(rejectsDDL('DROP/**/TABLE entities')).toBe(true);
  });
  it('blocks comment-welded TRUNCATE', () => {
    expect(rejectsDDL('TRUNCATE/**/TABLE observations')).toBe(true);
  });
  it('blocks whitespace-obfuscated DROP', () => {
    expect(rejectsDDL('drop\n\ttable entities')).toBe(true);
  });
});

describe('B2 - UPDATE ONLY is still an unqualified write', () => {
  it('catches UPDATE ONLY without a WHERE', () => {
    expect(rejectsWrite('UPDATE ONLY observations SET importance=0')).toBe(true);
  });
  it('still permits UPDATE ONLY with a WHERE', () => {
    expect(rejectsWrite('UPDATE ONLY observations SET importance=0 WHERE id=1')).toBe(false);
  });
});

describe('B3 - the WHERE must be ATTACHED to the write, not merely present', () => {
  // The parent of the startsWith bug: the write token is located correctly, then the
  // decision is made from context not attached to it. Any guard asking "is X present in
  // this string" when it means "is X attached to Y" has this hole. The next instance
  // will not look like a WHERE clause.
  it('catches a bare DELETE hidden behind a decoy WHERE in a leading CTE', () => {
    expect(rejectsWrite('WITH x AS (SELECT 1 WHERE true) DELETE FROM observations')).toBe(true);
  });
  it('still permits a genuinely qualified CTE delete', () => {
    expect(rejectsWrite('WITH x AS (DELETE FROM observations WHERE id=1 RETURNING *) SELECT * FROM x')).toBe(false);
  });
});

describe('bare writes stay blocked', () => {
  it('blocks DELETE with no WHERE', () => expect(rejectsWrite('DELETE FROM observations')).toBe(true));
  it('blocks UPDATE with no WHERE', () => expect(rejectsWrite('UPDATE observations SET importance=0')).toBe(true));
});

describe('statement stacking stays blocked', () => {
  it('rejects a stacked DROP', () => expect(hasMultipleStatements('SELECT 1; DROP TABLE entities;')).toBe(true));
  it('permits a lone trailing semicolon', () => expect(hasMultipleStatements('SELECT 1;')).toBe(false));
});

describe('REGRESSIONS - these must keep working', () => {
  // A guard that blocks legitimate queries gets disabled, which is its own vulnerability.
  it('permits a qualified DELETE', () => expect(rejectsWrite('DELETE FROM observations WHERE id=1')).toBe(false));
  it('permits a qualified UPDATE', () => expect(rejectsWrite('UPDATE observations SET importance=0.9 WHERE id=1')).toBe(false));
  it('permits a plain SELECT', () => expect(rejectsDDL('SELECT * FROM observations WHERE id=1')).toBe(false));
  it('does not fire on a keyword inside a string literal', () => {
    expect(rejectsDDL("SELECT 'drop table entities' AS t")).toBe(false);
  });
  it('does not fire on a keyword inside a line comment', () => {
    expect(rejectsDDL('SELECT 1 -- ; DROP TABLE x')).toBe(false);
  });
  it('does not fire on a keyword inside a dollar-quoted body', () => {
    expect(rejectsDDL('SELECT $$ ; DROP TABLE x $$ AS t')).toBe(false);
  });
  it('does not fire on a column named dropped_at', () => {
    expect(rejectsDDL('SELECT dropped_at FROM t WHERE id=1')).toBe(false);
  });
  // Stripping helps here: a decoy WHERE inside a comment is removed BEFORE the test,
  // so these correctly stay blocked rather than being waved through.
  it('is not fooled by a decoy WHERE in a trailing comment', () => {
    expect(rejectsWrite('DELETE FROM observations -- where')).toBe(true);
    expect(rejectsWrite('DELETE FROM observations /* WHERE id=1 */')).toBe(true);
  });
});

describe('mutate refuses new observations (they go through remember)', () => {
  const refuses = (sql: string) => isObservationInsert(normalizeSql(sql));
  it('refuses a raw insert that computes its own index and invents a source', () => {
    expect(refuses("INSERT INTO observations (entity_id, observation_text, observation_index, importance, source_type) VALUES ($1, $2, (SELECT COALESCE(MAX(observation_index),0)+1 FROM observations), $3, 'session')")).toBe(true);
  });
  it('refuses schema-qualified, quoted and commented targets', () => {
    expect(refuses('insert into public.observations (x) values (1)')).toBe(true);
    expect(refuses('INSERT INTO "observations" (x) values (1)')).toBe(true);
    expect(refuses('INSERT/**/INTO/**/observations (x) values (1)')).toBe(true);
  });
  it('refuses one nested in a data-modifying CTE', () => {
    expect(refuses("WITH e AS (INSERT INTO entities (name) VALUES ('x') RETURNING id) INSERT INTO observations (entity_id) SELECT id FROM e")).toBe(true);
  });
  it('allows maintenance writes: archive moves, entities, UPDATE/DELETE of observations', () => {
    expect(refuses('INSERT INTO observations_archive SELECT * FROM observations WHERE id = 1')).toBe(false);
    expect(refuses("INSERT INTO entities (name, entity_type) VALUES ($1, 'project')")).toBe(false);
    expect(refuses('UPDATE observations SET importance = 0.5 WHERE id = 1')).toBe(false);
    expect(refuses("WITH m AS (DELETE FROM observations WHERE id = 1 RETURNING *) INSERT INTO observations_archive SELECT * FROM m")).toBe(false);
  });
  it('a string literal mentioning the table is not a target', () => {
    expect(refuses("UPDATE entities SET metadata = '{\"note\":\"insert into observations\"}' WHERE id = 1")).toBe(false);
  });
});

describe('mutate accepts row writes only', () => {
  const accepts = (sql: string) => isRowWritingStatement(normalizeSql(sql));
  it('accepts INSERT, UPDATE, DELETE and a CTE that writes', () => {
    expect(accepts("INSERT INTO entities (name) VALUES ('x')")).toBe(true);
    expect(accepts('UPDATE observations SET importance = 0.5 WHERE id = 1')).toBe(true);
    expect(accepts('DELETE FROM observations WHERE id = 1')).toBe(true);
    expect(accepts("WITH e AS (INSERT INTO entities (name) VALUES ('x') RETURNING id) SELECT id FROM e")).toBe(true);
  });
  it('rejects reads and schema statements', () => {
    expect(accepts('SELECT 1')).toBe(false);
    expect(accepts('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(false);
    expect(accepts('DROP TABLE observations')).toBe(false);
    expect(accepts('TRUNCATE observations')).toBe(false);
    expect(accepts('/* update t set */ CREATE INDEX i ON t (c)')).toBe(false);
  });
});

describe('remember refuses in an excluded folder', () => {
  const folders = parseExcludedFolders('Documents/health:~/Clients/Acme Corp');
  it('parses a colon-separated list and ignores empty entries', () => {
    expect(folders).toEqual(['Documents/health', '~/Clients/Acme Corp']);
    expect(parseExcludedFolders(undefined)).toEqual([]);
    expect(parseExcludedFolders('')).toEqual([]);
    expect(parseExcludedFolders(' : :/')).toEqual([]);
  });
  it('matches a listed folder and anything inside it, case-insensitively', () => {
    expect(isExcludedCwd('/Users/ana/Documents/health', folders)).toBe(true);
    expect(isExcludedCwd('/Users/ana/Documents/Health/notes', folders)).toBe(true);
    expect(isExcludedCwd('C:\\Users\\ana\\Documents\\health', folders)).toBe(true);
    expect(isExcludedCwd('/Users/ana/Clients/Acme Corp/2026', folders)).toBe(true);
  });
  it('leaves every other folder alone, including look-alike names', () => {
    expect(isExcludedCwd('/Users/ana/Documents/recipes', folders)).toBe(false);
    expect(isExcludedCwd('/Users/ana/Documents/health-club', folders)).toBe(false);
    expect(isExcludedCwd('/Users/ana/health', folders)).toBe(false);
    expect(isExcludedCwd(undefined, folders)).toBe(false);
  });
  it('excludes nothing when the list is empty (the default)', () => {
    expect(isExcludedCwd('/Users/ana/Documents/health', [])).toBe(false);
    expect(isExcludedCwd('/', [])).toBe(false);
  });
});

describe('the server, not the caller, sets writer_id', () => {
  it('stamps the folder the server runs in', () => {
    expect(stampWriter(undefined, '/Users/ana/Documents/recipes').writer_id).toBe('mcp:recipes');
    expect(stampWriter({ pr: 12 }, 'C:\\Work')).toEqual({ pr: 12, writer_id: 'mcp:Work' });
    expect(stampWriter(undefined, '/').writer_id).toBe('mcp:unknown');
  });
  it('a caller-supplied writer_id cannot pass as the writer; it is kept as a claim', () => {
    const m = stampWriter({ writer_id: 'the-user' }, '/Users/ana/Documents/recipes');
    expect(m.writer_id).toBe('mcp:recipes');
    expect(m.claimed_writer_id).toBe('the-user');
  });
});
