/**
 * reads.test.ts - the contract is FAIL-OPEN, so most of these assert that a
 * broken log stays quiet rather than that a working one writes. A telemetry
 * helper that throws on a read path would be worse than no telemetry at all.
 */
import { describe, expect, it } from 'bun:test';
import { recordReads } from './reads';
import type { SqlRunner } from './remember';

/** Captures what would have been sent, so the SQL shape is assertable without a DB. */
function spy() {
  const calls: Array<{ text: string; params: unknown[] }> = [];
  const run: SqlRunner = async (text, params) => { calls.push({ text, params }); return []; };
  return { run, calls };
}

describe('recordReads - the fail-open contract', () => {
  it('swallows a throwing runner and reports 0, never rethrows', async () => {
    const boom: SqlRunner = async () => { throw new Error('relation "observation_reads" does not exist'); };
    expect(await recordReads(boom, { ids: [1, 2], reader: 'mcp-search' })).toBe(0);
  });

  it('survives a runner that rejects asynchronously', async () => {
    const boom: SqlRunner = () => Promise.reject(new Error('connection terminated'));
    expect(await recordReads(boom, { ids: [7], reader: 'retrieve-hook' })).toBe(0);
  });

  it('does not call the database at all for an empty result set', async () => {
    const { run, calls } = spy();
    expect(await recordReads(run, { ids: [], reader: 'dashboard' })).toBe(0);
    expect(calls.length).toBe(0);
  });

  it('tolerates junk ids without throwing and drops them', async () => {
    const { run, calls } = spy();
    // NaN/0/negative/fractional cannot be observation ids; logging them would put
    // rows in the table that can never join back to anything.
    const n = await recordReads(run, { ids: [1, 0, -3, NaN, 2.5, 4], reader: 'sdk' });
    expect(n).toBe(2);
    expect(calls[0].params[0]).toBe('{1,4}');
  });
});

describe('recordReads - what it writes when it works', () => {
  it('sends ONE statement regardless of result size', async () => {
    const { run, calls } = spy();
    await recordReads(run, { ids: Array.from({ length: 50 }, (_, i) => i + 1), reader: 'mcp-search' });
    expect(calls.length).toBe(1);
  });

  it('preserves relevance order as result_rank via WITH ORDINALITY', async () => {
    const { run, calls } = spy();
    await recordReads(run, { ids: [9, 3, 7], reader: 'mcp-search' });
    expect(calls[0].text).toContain('WITH ORDINALITY');
    expect(calls[0].params[0]).toBe('{9,3,7}'); // order is the rank
  });

  it('sends ids as a Postgres ARRAY LITERAL STRING, never a JS array', async () => {
    // Load-bearing: Bun's SQL driver throws on a JS number array bound to int[].
    // recordReads fails open, so that would surface as NOTHING: searches return rows
    // and the log stays empty, with no error anywhere. A string is marshalled
    // identically by every driver.
    const { run, calls } = spy();
    await recordReads(run, { ids: [30110, 30111], reader: 'sdk' });
    expect(typeof calls[0].params[0]).toBe('string');
    expect(calls[0].params[0]).toBe('{30110,30111}');
    expect(Array.isArray(calls[0].params[0])).toBe(false);
  });

  it('truncates a long query rather than refusing to log it', async () => {
    const { run, calls } = spy();
    await recordReads(run, { ids: [1], reader: 'worker', query: 'x'.repeat(900) });
    expect((calls[0].params[2] as string).length).toBe(500);
  });

  it('caps a bulk scan so it cannot drown the signal', async () => {
    const { run, calls } = spy();
    const n = await recordReads(run, { ids: Array.from({ length: 1000 }, (_, i) => i + 1), reader: 'sdk' });
    expect(n).toBe(200);
    // count the ids INSIDE the literal, not the literal's character length
    expect((calls[0].params[0] as string).slice(1, -1).split(',').length).toBe(200);
  });

  it('records a null query for paths that have none', async () => {
    const { run, calls } = spy();
    await recordReads(run, { ids: [1], reader: 'retrieve-hook' });
    expect(calls[0].params[2]).toBeNull();
  });
});

describe('recordReads - session id', () => {
  const UUID = '11111111-2222-4333-8444-555555555555';
  it('writes session_id when given a uuid', async () => {
    const { run, calls } = spy();
    expect(await recordReads(run, { ids: [5], reader: 'retrieve-hook', sessionId: UUID })).toBe(1);
    expect(calls.length).toBe(1);
    expect(calls[0].text).toContain('session_id');
    expect(calls[0].params[4]).toBe(UUID);
  });
  it('drops a session id that is not uuid-shaped', async () => {
    const { run, calls } = spy();
    await recordReads(run, { ids: [5], reader: 'retrieve-hook', sessionId: 'session_01NotAUuid' });
    expect(calls[0].text).not.toContain('session_id');
    expect(calls[0].params.length).toBe(4);
  });
  it('falls back to the legacy insert when the column does not exist yet', async () => {
    const calls: string[] = [];
    const run: SqlRunner = async (text) => {
      calls.push(text);
      if (text.includes('session_id')) throw new Error('column "session_id" of relation "observation_reads" does not exist');
      return [];
    };
    expect(await recordReads(run, { ids: [5, 6], reader: 'retrieve-hook', sessionId: UUID })).toBe(2);
    expect(calls.length).toBe(2);
    expect(calls[1]).not.toContain('session_id');
  });
  it('omitting sessionId sends the statement without session_id', async () => {
    const { run, calls } = spy();
    await recordReads(run, { ids: [5], reader: 'sdk' });
    expect(calls[0].text).not.toContain('session_id');
  });
});
