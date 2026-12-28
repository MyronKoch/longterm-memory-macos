/**
 * commands.test.ts - the parts of the subcommands that need no database:
 * argument parsing, and failing with one FAIL line and exit code 1.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { embedBacklogCommand, parseLimit, selftestCommand } from './commands';
import { checkDatabaseUrl } from './config';

const savedUrl = process.env.DATABASE_URL;
const savedEmbed = process.env.LTM_EMBED_URL;
afterEach(() => {
  if (savedUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedUrl;
  if (savedEmbed === undefined) delete process.env.LTM_EMBED_URL;
  else process.env.LTM_EMBED_URL = savedEmbed;
});

describe('embed-backlog --limit', () => {
  it('defaults to 200 and accepts both spellings', () => {
    expect(parseLimit([])).toBe(200);
    expect(parseLimit(['--limit', '50'])).toBe(50);
    expect(parseLimit(['--limit=7'])).toBe(7);
  });
  it('rejects anything that is not a whole number of 1 or more', () => {
    for (const bad of [['--limit'], ['--limit', 'abc'], ['--limit', '0'], ['--limit', '-3'], ['--limit=1.5']]) {
      expect(parseLimit(bad)).toHaveProperty('error');
    }
  });
});

describe('checkDatabaseUrl', () => {
  it('accepts a postgres URL and reports host:port/database without credentials', () => {
    expect(checkDatabaseUrl('postgresql://ltm_mcp:secret@127.0.0.1:55432/ltm')).toEqual({
      ok: true, url: 'postgresql://ltm_mcp:secret@127.0.0.1:55432/ltm', target: '127.0.0.1:55432/ltm',
    });
    expect(checkDatabaseUrl('postgres://u@db.local/ltm')).toMatchObject({ ok: true, target: 'db.local:5432/ltm' });
  });
  it('rejects a missing value, an unfilled template, a wrong scheme and garbage, never echoing the value', () => {
    for (const bad of [undefined, '', 'postgresql://u:secret@${HOST}/db', 'mysql://u:secret@h/db', 'not a url secret']) {
      const r = checkDatabaseUrl(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).not.toContain('secret');
    }
  });
});

describe('embed-backlog: failures are one FAIL line, exit 1, and reach the status file', () => {
  const run = async (args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'ltm-embed-status-'));
    const lines: string[] = [];
    try {
      const code = await embedBacklogCommand(args, { print: (l) => lines.push(l), stateDir: dir });
      return { code, lines, status: readFileSync(join(dir, 'embed.status'), 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('no DATABASE_URL', async () => {
    delete process.env.DATABASE_URL;
    const r = await run([]);
    expect(r.code).toBe(1);
    expect(r.lines).toEqual(['FAIL no connection string (DATABASE_URL is not set)']);
    expect(r.status.split('\n')[0]).toBe(r.lines[0]!);
  });

  it('a bad --limit', async () => {
    const r = await run(['--limit', 'lots']);
    expect(r.code).toBe(1);
    expect(r.lines[0]).toStartWith('FAIL --limit must be');
  });

  it('a database that is not there, without leaking the password', async () => {
    // Port 9 (discard) on localhost: nothing listens there.
    process.env.DATABASE_URL = 'postgresql://ltm_mcp:topsecret@127.0.0.1:9/nowhere';
    const r = await run([]);
    expect(r.code).toBe(1);
    expect(r.lines.length).toBe(1);
    expect(r.lines[0]).toStartWith('FAIL ');
    expect(r.lines[0]).not.toContain('topsecret');
    expect(r.status).not.toContain('topsecret');
  });
});

describe('selftest: fails closed', () => {
  it('reports FAIL lines and SELFTEST FAILED, exit 1, when nothing is reachable', async () => {
    delete process.env.DATABASE_URL;
    process.env.LTM_EMBED_URL = 'http://127.0.0.1:9/v1/embeddings';
    const lines: string[] = [];
    const code = await selftestCommand({ print: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines[0]).toStartWith('FAIL database reachable');
    expect(lines.some((l) => l.startsWith('FAIL embedder'))).toBe(true);
    expect(lines.at(-1)).toBe('SELFTEST FAILED');
  });
});
