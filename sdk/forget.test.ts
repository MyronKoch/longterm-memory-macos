/**
 * forget.test.ts - forgetting HIDES a memory from recall() and never deletes it.
 *
 * Integration tests, opt-in (see testdb.ts); each runs in a transaction that is rolled back.
 * recall() is asked by entity name, so these do not need the embedding service.
 */
import { it, expect } from 'bun:test';
import { remember, bunRunner } from './remember';
import { recall } from './recall';
import { forget } from './forget';
import { dbDescribe, inRollback, uniqueName } from './testdb';

// queryEmbedding: null = "the embedding service did not answer", so no HTTP call is made
// and only the exact-entity gather runs. logReads: false keeps the read log out of it.
const search = (tx: any, entity: string) =>
  recall(tx, { query: 'anything', entity, queryEmbedding: null, logReads: false });

dbDescribe('forget() - hides, never deletes', () => {
  it('a forgotten memory no longer comes back from recall, and the row still exists', async () => {
    await inRollback(async (tx) => {
      const entity = uniqueName('forget');
      const keep = await remember(bunRunner(tx), { entity, text: 'the dog is called Biscuit', type: 'context', source: 'capture', entityType: 'test' });
      const gone = await remember(bunRunner(tx), { entity, text: 'the old address is 12 Elm Street', type: 'context', source: 'capture' });

      expect((await search(tx, entity)).map((r) => r.id).sort()).toEqual([keep.id, gone.id].sort());

      const out = await forget(bunRunner(tx), { id: gone.id, reason: 'moved house' });
      expect(out).toEqual({ id: gone.id, entity, text: 'the old address is 12 Elm Street', alreadyForgotten: false });

      // Hidden from search...
      expect((await search(tx, entity)).map((r) => r.id)).toEqual([keep.id]);

      // ...but still in the table, text intact, flagged in metadata as a jsonb OBJECT.
      const [row] = await tx`SELECT observation_text, metadata, jsonb_typeof(metadata) AS shape FROM observations WHERE id = ${gone.id}`;
      expect(row.observation_text).toBe('the old address is 12 Elm Street');
      expect(row.shape).toBe('object');
      expect(row.metadata.forgotten).toBe(true);
      expect(row.metadata.forgotten_reason).toBe('moved house');
      expect(Number.isNaN(Date.parse(row.metadata.forgotten_at))).toBe(false);
    });
  });

  it('keeps the metadata the memory already had', async () => {
    await inRollback(async (tx) => {
      const r = await remember(bunRunner(tx), { entity: uniqueName('meta'), text: 'has metadata', type: 'insight', source: 'capture', entityType: 'test', metadata: { writer_id: 'mcp:test' } });
      await forget(bunRunner(tx), { id: r.id });
      const [row] = await tx`SELECT metadata FROM observations WHERE id = ${r.id}`;
      expect(row.metadata.writer_id).toBe('mcp:test');
      expect(row.metadata.forgotten).toBe(true);
      expect(row.metadata.forgotten_reason).toBeNull();
    });
  });

  it('stating a forgotten fact again stores a NEW visible memory instead of returning the hidden one', async () => {
    await inRollback(async (tx) => {
      const entity = uniqueName('again');
      const first = await remember(bunRunner(tx), { entity, text: 'prefers tea', type: 'insight', source: 'capture', entityType: 'test' });
      await forget(bunRunner(tx), { id: first.id });
      const second = await remember(bunRunner(tx), { entity, text: 'prefers tea', type: 'insight', source: 'capture' });
      expect(second.deduped).toBe(false);
      expect(second.id).not.toBe(first.id);
      expect((await search(tx, entity)).map((r) => r.id)).toEqual([second.id]);
    });
  });

  it('is idempotent, and reports an unknown id as null rather than throwing', async () => {
    await inRollback(async (tx) => {
      const r = await remember(bunRunner(tx), { entity: uniqueName('twice'), text: 'forget me twice', type: 'insight', source: 'capture', entityType: 'test' });
      expect((await forget(bunRunner(tx), { id: r.id }))?.alreadyForgotten).toBe(false);
      expect((await forget(bunRunner(tx), { id: r.id }))?.alreadyForgotten).toBe(true);
      expect(await forget(bunRunner(tx), { id: 2147483000 })).toBeNull();
      expect(await forget(bunRunner(tx), { id: -1 })).toBeNull();
    });
  });
});
