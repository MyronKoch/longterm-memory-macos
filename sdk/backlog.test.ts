/**
 * backlog.test.ts - memories saved without an embedding get one on the next run.
 *
 * The embedding service is a STUB started here on a random localhost port, so these need
 * no Ollama or LM Studio. They do need the scratch database (opt-in, see testdb.ts), and
 * every test runs in a transaction that is rolled back.
 */
import { it, expect, beforeAll, afterAll } from 'bun:test';
import { remember, bunRunner } from './remember';
import { forget } from './forget';
import { embedBacklog, backlogLine } from './backlog';
import { EMBED_DIM } from './embed';
import { dbDescribe, inRollback, uniqueName } from './testdb';

const STUB_MODEL = 'stub-embedder';
const saved = { url: process.env.LTM_EMBED_URL, model: process.env.LTM_EMBED_MODEL };
let stub: ReturnType<typeof Bun.serve>;
let stubUrl = '';
let deadUrl = '';
let stubCalls = 0;

beforeAll(() => {
  // A port that was just open and is now closed: connecting to it is refused at once.
  const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  deadUrl = `http://127.0.0.1:${closed.port}/v1/embeddings`;
  closed.stop(true);

  stub = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      stubCalls++;
      const body = (await req.json()) as { input: string; model: string };
      // One poisoned text, so a single row can fail while the service is up.
      if (body.input.includes('UNEMBEDDABLE')) return new Response('no', { status: 500 });
      const embedding = Array.from({ length: EMBED_DIM }, (_, i) => ((body.input.length + i) % 7) / 10 + 0.01);
      return Response.json({ data: [{ embedding }], model: body.model });
    },
  });
  stubUrl = `http://127.0.0.1:${stub.port}/v1/embeddings`;
  process.env.LTM_EMBED_MODEL = STUB_MODEL;
});

afterAll(() => {
  stub?.stop(true);
  // Other test files share this process: put the environment back.
  if (saved.url === undefined) delete process.env.LTM_EMBED_URL;
  else process.env.LTM_EMBED_URL = saved.url;
  if (saved.model === undefined) delete process.env.LTM_EMBED_MODEL;
  else process.env.LTM_EMBED_MODEL = saved.model;
});

const embeddingOf = async (tx: any, id: number) => {
  const [row] = await tx`SELECT embedding IS NOT NULL AS has, embedding_model, embedding_dim, embedded_at FROM observations WHERE id = ${id}`;
  return row;
};
const pending = async (tx: any) => (await embedBacklog(bunRunner(tx), { limit: 0 })).remaining;

dbDescribe('embedBacklog()', () => {
  it('a memory saved while the embedder is unreachable is embedded on the next run', async () => {
    await inRollback(async (tx) => {
      const before = await pending(tx);

      // Saved deliberately (source agent = embed inline), but the service is down.
      process.env.LTM_EMBED_URL = deadUrl;
      const r = await remember(bunRunner(tx), { entity: uniqueName('backlog'), text: 'saved while the embedder was down', type: 'insight', source: 'agent', entityType: 'test' });
      expect(r.embeddingState).toBe('failed');
      expect((await embeddingOf(tx, r.id)).has).toBe(false);

      // Still down: nothing is attempted, and it is a skip, not a failure.
      const skipped = await embedBacklog(bunRunner(tx));
      expect(skipped).toEqual({ skipped: true, embedded: 0, failed: 0, remaining: before + 1 });
      expect(backlogLine(skipped)).toBe(`SKIP embedder unreachable remaining=${before + 1}`);
      expect((await embeddingOf(tx, r.id)).has).toBe(false);

      // The service comes up; the next run embeds it.
      process.env.LTM_EMBED_URL = stubUrl;
      const done = await embedBacklog(bunRunner(tx));
      expect(done.skipped).toBe(false);
      expect(done.failed).toBe(0);
      expect(done.embedded).toBe(before + 1);
      expect(done.remaining).toBe(0);
      expect(backlogLine(done)).toBe(`OK embedded=${before + 1} failed=0 remaining=0`);

      const row = await embeddingOf(tx, r.id);
      expect(row.has).toBe(true);
      expect(row.embedding_model).toBe(STUB_MODEL);
      expect(row.embedding_dim).toBe(EMBED_DIM);
      expect(row.embedded_at).not.toBeNull();
    });
  });

  it('skips a forgotten memory and does not count it as remaining', async () => {
    await inRollback(async (tx) => {
      process.env.LTM_EMBED_URL = stubUrl;
      const before = await pending(tx);
      const entity = uniqueName('forgotten');
      const kept = await remember(bunRunner(tx), { entity, text: 'still wanted', type: 'insight', source: 'capture', entityType: 'test' });
      const gone = await remember(bunRunner(tx), { entity, text: 'asked to be forgotten', type: 'insight', source: 'capture' });
      await forget(bunRunner(tx), { id: gone.id });
      expect(await pending(tx)).toBe(before + 1); // the forgotten one is not in the backlog

      const done = await embedBacklog(bunRunner(tx));
      expect(done.remaining).toBe(0);
      expect((await embeddingOf(tx, kept.id)).has).toBe(true);
      expect((await embeddingOf(tx, gone.id)).has).toBe(false);
    });
  });

  it('one memory that cannot be embedded is counted and left for the next run; the rest still embed', async () => {
    await inRollback(async (tx) => {
      process.env.LTM_EMBED_URL = stubUrl;
      const before = await pending(tx);
      const entity = uniqueName('partial');
      const bad = await remember(bunRunner(tx), { entity, text: 'UNEMBEDDABLE text', type: 'insight', source: 'capture', entityType: 'test' });
      const good = await remember(bunRunner(tx), { entity, text: 'ordinary text', type: 'insight', source: 'capture' });

      const done = await embedBacklog(bunRunner(tx));
      expect(done.failed).toBe(1);
      expect(done.embedded).toBe(before + 1);
      expect(done.remaining).toBe(1);
      expect((await embeddingOf(tx, bad.id)).has).toBe(false);
      expect((await embeddingOf(tx, good.id)).has).toBe(true);
    });
  });

  it('honours the limit, oldest first, and terminates when every row in reach fails', async () => {
    await inRollback(async (tx) => {
      process.env.LTM_EMBED_URL = stubUrl;
      // Clear whatever backlog the scratch database already has, so the limit below
      // is spent on these three rows only.
      await embedBacklog(bunRunner(tx), { limit: 100000 });
      const entity = uniqueName('limit');
      const ids: number[] = [];
      for (const text of ['first', 'second', 'third']) {
        ids.push((await remember(bunRunner(tx), { entity, text, type: 'insight', source: 'capture', entityType: 'test' })).id);
      }
      // Rows written in one transaction share created_at, so the id breaks the tie.
      const done = await embedBacklog(bunRunner(tx), { limit: 2 });
      expect(done).toEqual({ skipped: false, embedded: 2, failed: 0, remaining: 1 });
      expect((await embeddingOf(tx, ids[0]!)).has).toBe(true);
      expect((await embeddingOf(tx, ids[1]!)).has).toBe(true);
      expect((await embeddingOf(tx, ids[2]!)).has).toBe(false);

      const bad = await remember(bunRunner(tx), { entity, text: 'UNEMBEDDABLE again', type: 'insight', source: 'capture' });
      const again = await embedBacklog(bunRunner(tx), { limit: 50 });
      expect(again).toEqual({ skipped: false, embedded: 1, failed: 1, remaining: 1 });
      expect((await embeddingOf(tx, bad.id)).has).toBe(false);
    });
  });

  it('with nothing to do, does not call the embedding service at all', async () => {
    await inRollback(async (tx) => {
      process.env.LTM_EMBED_URL = stubUrl;
      await embedBacklog(bunRunner(tx), { limit: 100000 });
      const calls = stubCalls;
      expect(await embedBacklog(bunRunner(tx))).toEqual({ skipped: false, embedded: 0, failed: 0, remaining: 0 });
      expect(stubCalls).toBe(calls);
    });
  });
});
