/**
 * guards.ts - SQL guard predicates for the `query` and `mutate` tools, plus the two
 * guards on `remember` (excluded folders, writer stamping).
 *
 * They live in their own module so they can be TESTED. Three bypasses once lived in
 * guards like these undetected - each one a regex that reads correctly and is wrong.
 *
 * THESE ARE A DENY-LIST, NOT A BOUNDARY. The boundary is the database ROLE (ltm_mcp:
 * no DELETE, no TRUNCATE, no DDL), precisely because guards in application code are one
 * clever statement away from being wrong. Assume a fourth hole. Treat this file as
 * blast-radius reduction, never as a gate you can lean on.
 *
 * THE THREE BYPASSES (each confirmed EXECUTABLE against PostgreSQL 17 on a throwaway
 * database, not merely matched against a regex):
 *
 *   BYPASS 1 - COMMENTS WELD TOKENS.  `DROP/**''/TABLE t` stripped to "DROPTABLE t",
 *     which /\bdrop\b/ does not match. Postgres executes it and the table is gone.
 *     Root cause was one character of asymmetry: string literals were replaced by a
 *     two-character placeholder (so neighbours stayed apart) while comments were
 *     removed ENTIRELY (so neighbours fused). Fix: comments emit a space.
 *
 *   BYPASS 2 - `UPDATE ONLY t SET ...` slipped the unqualified-write check, because
 *     \S+ consumed "only" and then required `set` where the table name stood.
 *     Confirmed: overwrote every row with no WHERE. Fix: optional (only\s+) group.
 *
 *   BYPASS 3 - A DECOY `WHERE` ANYWHERE unlocked a bare DELETE:
 *     `WITH x AS (SELECT 1 WHERE true) DELETE FROM observations` passed, because the
 *     check asked whether a WHERE existed ANYWHERE in the statement rather than
 *     whether one was attached to the write. Fix: only look AFTER the write token.
 *     GENERALISE THIS ONE: anywhere a guard asks "is X present in this string" when
 *     it means "is X attached to Y", the same hole exists - and the next instance
 *     will not look like a WHERE clause.
 *
 * Order is load-bearing: every predicate runs on normalizeSql() output, never raw
 * input. A guard applied to raw SQL has a comment-shaped bypass by construction.
 */

/**
 * Strip comments and string/identifier literals, replacing each literal with a placeholder.
 *
 * The old guards ran a comment-stripping regex and then indexOf(';') over the raw text, which
 * is not SQL-aware: a semicolon INSIDE a string literal counted as a statement separator, so a
 * single valid INSERT whose text contained ';' was rejected as "multi-statement". Scanning
 * with literal state fixes that class.
 */
export function stripLiteralsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {                    // line comment
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';   // SPACE, not nothing: see BYPASS 1 below
      continue;
    }
    if (c === '/' && next === '*') {                    // block comment
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';   // SPACE, not nothing: see BYPASS 1 below
      continue;
    }
    if (c === "'" || c === '"') {                       // string / quoted identifier
      const quote = c;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; } // escaped doubled quote
          i++;
          break;
        }
        i++;
      }
      out += quote === "'" ? "''" : '""';                // placeholder, no inner content
      continue;
    }
    if (c === '$') {                                     // dollar-quoted body: $tag$ ... $tag$
      const m = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? sql.length : end + tag.length;
        out += "''";
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

export function hasMultipleStatements(sql: string): boolean {
  const stripped = stripLiteralsAndComments(sql).trim();
  const semiPos = stripped.indexOf(';');
  return semiPos >= 0 && stripped.slice(semiPos + 1).trim().length > 0;
}

export function normalizeSql(sql: string): string {
  return stripLiteralsAndComments(sql).replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * True for statements that write rows, including a data-modifying CTE - the
 * "WITH e AS (INSERT .. RETURNING id) INSERT INTO .. SELECT .. FROM e" shape.
 *
 * The old check was `normalized.startsWith(op)`, which rejected every CTE because it leads
 * with `with`. That mattered: attributing an observation to an entity in ONE atomic statement
 * requires exactly this shape, so the guard was forcing writers into two round-trips (upsert
 * the entity, then insert) with no transaction around them.
 */
export function isRowWritingStatement(normalized: string): boolean {
  if (/^(insert|update|delete)\b/.test(normalized)) return true;
  // A CTE only qualifies if it actually writes somewhere - a read-only WITH belongs in `query`.
  return /^with\b/.test(normalized) && /\b(insert\s+into|update\s+\S+\s+set|delete\s+from)\b/.test(normalized);
}

/**
 * Destructive DDL. No tool in this server runs schema statements (there is no general
 * `sql` tool, on purpose), so nothing calls this today. It stays, tested, so that a
 * future tool that accepts wider SQL starts from a guard whose known bypasses are closed.
 */
const BLOCKED_DDL = [/\bdrop\b/, /\btruncate\b/, /\balter\s+role\b/, /\balter\s+user\b/, /\bgrant\b/, /\brevoke\b/, /\bcopy\b/];

export function isDDLBlocked(sql: string): boolean {
  return BLOCKED_DDL.some((re) => re.test(normalizeSql(sql)));
}

/**
 * A row-writing statement with no WHERE ATTACHED TO IT.
 * `(only\s+)?` is BYPASS 2; slicing after the match is BYPASS 3.
 */
const WRITE_TOKEN = /\b(delete\s+from|update\s+(only\s+)?\S+\s+set)\b/;

export function isUnqualifiedWrite(sql: string): boolean {
  const normalized = normalizeSql(sql);
  const m = WRITE_TOKEN.exec(normalized);
  if (!m) return false;
  return !/\bwhere\b/.test(normalized.slice(m.index + m[0].length));
}

/**
 * An INSERT that targets `observations`, anywhere in the statement (a data-modifying
 * CTE included). The `mutate` tool refuses these: new memories go through `remember`,
 * which owns the entity counter, the vocabulary and the 800-char cap.
 *
 * WHY THIS IS A GUARD AND NOT A NOTE. A tool description that says "use remember
 * instead" is not enough: a caller following an old recipe still wrote rows here with a
 * source outside the vocabulary, empty metadata and no counter bump, some over the
 * 800-char cap.
 *
 * A quoted target normalizes to `""` (literals are stripped before matching), so a quoted
 * table name is refused too rather than waved through. `observations_archive` is NOT
 * matched: `_` is a word character, so there is no \b after `observations`.
 */
const OBSERVATION_INSERT = /\binsert\s+into\s+(?:public\s*\.\s*)?(?:observations\b|"")/;

export function isObservationInsert(normalized: string): boolean {
  return OBSERVATION_INSERT.test(normalized);
}

/**
 * Folders whose conversations must stay out of memory.
 *
 * Some hosts start this server in the folder the conversation is about, so process.cwd()
 * says which folder that is. A user can list folders (a health folder, a client's
 * folder) and `remember` refuses to save anything while the server runs inside one.
 *
 * LTM_EXCLUDED_FOLDERS: colon-separated, default empty (nothing excluded). Each entry is
 * a path or the tail of one, compared case-insensitively by whole path segments:
 * "Documents/health" matches /Users/ana/Documents/health and anything inside it, but
 * not /Users/ana/Documents/health-club. A leading "~" is ignored.
 */
export function parseExcludedFolders(raw: string | null | undefined): string[] {
  return (raw ?? '').split(':').map((f) => f.trim()).filter((f) => pathSegs(f).length > 0);
}

export const EXCLUDED_FOLDERS: readonly string[] = parseExcludedFolders(process.env.LTM_EXCLUDED_FOLDERS);

function pathSegs(p: string): string[] {
  return p.replace(/\\/g, '/').toLowerCase().split('/').filter((seg) => seg && seg !== '~');
}

/** True when `cwd` is an excluded folder or anywhere inside one. */
export function isExcludedCwd(cwd: string | null | undefined, folders: readonly string[] = EXCLUDED_FOLDERS): boolean {
  if (!cwd) return false;
  const s = pathSegs(cwd);
  return folders.map(pathSegs).some((ex) => {
    if (ex.length === 0) return false; // an empty entry would match every folder
    for (let i = 0; i + ex.length <= s.length; i++) if (ex.every((e, j) => s[i + j] === e)) return true;
    return false;
  });
}

/**
 * WHO WROTE A MEMORY MUST NOT BE SOMETHING THE CALLER CHOOSES. `remember` accepts
 * free-form metadata, so a caller could otherwise send `writer_id: "the user"` and forge
 * the label a reader later trusts. The server sets writer_id itself, from the folder it
 * runs in, and keeps any caller-supplied value only as `claimed_writer_id`, so nothing is
 * lost and nothing passes as verified.
 */
/** The remember tool's metadata: free-form JSON by contract, plus the two keys this guard owns. */
export interface RememberMetadata {
  [key: string]: unknown;
  writer_id?: unknown;
  claimed_writer_id?: unknown;
}

export function stampWriter(metadata: RememberMetadata | undefined, cwd: string): RememberMetadata {
  const folder = cwd.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'unknown';
  const out: RememberMetadata = { ...(metadata ?? {}) };
  if ('writer_id' in out && out.writer_id !== `mcp:${folder}`) out.claimed_writer_id = out.writer_id;
  out.writer_id = `mcp:${folder}`;
  return out;
}
