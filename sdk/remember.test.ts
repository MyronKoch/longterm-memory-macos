/**
 * remember.test.ts - integration tests for the write surface.
 *
 * These run against a REAL schema (that is the point: the entity enforcement they verify
 * is enforced by real indexes and constraints), but every test body runs inside a
 * transaction that is ALWAYS rolled back, so the database is never changed.
 *
 * They need a Postgres with sql/schema.sql applied and are opt-in: see testdb.ts.
 * Without one they SKIP LOUDLY rather than fail or pass.
 */
import { it, expect } from 'bun:test';
import { remember, bunRunner, RememberError, contentHash, normalizeForHash, MAX_TEXT_LENGTH, embedModel } from './remember';
import { pg, dbDescribe, inRollback, uniqueName } from './testdb';

dbDescribe('remember() - entity enforcement (the load-bearing rule)', () => {
  it('REJECTS a missing entity instead of writing NULL entity_id', async () => {
    await inRollback(async (tx) => {
      await expect(
        remember(bunRunner(tx), { entity: '', text: 'orphan attempt', type: 'insight', source: 'capture' })
      ).rejects.toThrow(RememberError);
    });
  });

  it('always writes a non-NULL entity_id', async () => {
    await inRollback(async (tx) => {
      const r = await remember(bunRunner(tx), {
        entity: uniqueName('ent'), text: 'has a home', type: 'insight', source: 'capture', entityType: 'test',
      });
      const [row] = await tx`SELECT entity_id FROM observations WHERE id = ${r.id}`;
      expect(row.entity_id).not.toBeNull();
      expect(row.entity_id).toBe(r.entityId);
    });
  });

  it('creates the entity when missing, and REUSES it on the next write', async () => {
    await inRollback(async (tx) => {
      const name = uniqueName('reuse');
      const a = await remember(bunRunner(tx), { entity: name, text: 'first', type: 'insight', source: 'capture', entityType: 'test' });
      const b = await remember(bunRunner(tx), { entity: name, text: 'second', type: 'insight', source: 'capture' });
      expect(a.entityCreated).toBe(true);
      expect(b.entityCreated).toBe(false);
      expect(b.entityId).toBe(a.entityId);
    });
  });

  it('resolves entities CASE-INSENSITIVELY (no Acme/acme twins)', async () => {
    await inRollback(async (tx) => {
      const name = uniqueName('Case');
      const a = await remember(bunRunner(tx), { entity: name.toUpperCase(), text: 'upper', type: 'insight', source: 'capture', entityType: 'test' });
      const b = await remember(bunRunner(tx), { entity: name.toLowerCase(), text: 'lower', type: 'insight', source: 'capture' });
      expect(b.entityId).toBe(a.entityId); // one entity, not two
    });
  });
});

dbDescribe('remember() - closed vocabulary (fail loud, never store raw)', () => {
  it('REJECTS an out-of-vocab type and names the valid set', async () => {
    await inRollback(async (tx) => {
      await expect(
        remember(bunRunner(tx), { entity: uniqueName('v'), text: 'x', type: 'totally_invented_type', source: 'capture' })
      ).rejects.toThrow(/not in the controlled vocabulary/);
    });
  });

  it('NORMALIZES a known legacy type to canonical (session_outcome -> status)', async () => {
    await inRollback(async (tx) => {
      const r = await remember(bunRunner(tx), {
        entity: uniqueName('legacy'), text: 'legacy typed', type: 'session_outcome', source: 'capture-hook', entityType: 'test',
      });
      const [row] = await tx`SELECT observation_type, source_type FROM observations WHERE id = ${r.id}`;
      expect(row.observation_type).toBe('status');
      expect(row.source_type).toBe('capture');
    });
  });
});

dbDescribe('remember() - guards', () => {
  it('REJECTS text at/over the chunk threshold rather than auto-chunking', async () => {
    await inRollback(async (tx) => {
      await expect(
        remember(bunRunner(tx), { entity: uniqueName('long'), text: 'x'.repeat(MAX_TEXT_LENGTH), type: 'insight', source: 'capture' })
      ).rejects.toThrow(/does not auto-chunk/);
    });
  });

  it('REJECTS blank text and out-of-range importance', async () => {
    await inRollback(async (tx) => {
      const e = uniqueName('guard');
      await expect(remember(bunRunner(tx), { entity: e, text: '   ', type: 'insight', source: 'capture' })).rejects.toThrow(RememberError);
      await expect(remember(bunRunner(tx), { entity: e, text: 'ok', type: 'insight', source: 'capture', importance: 1.5 })).rejects.toThrow(/importance/);
    });
  });
});

dbDescribe('remember() - idempotency', () => {
  it('a repeated identical write returns the SAME row instead of duplicating', async () => {
    await inRollback(async (tx) => {
      const name = uniqueName('idem');
      const a = await remember(bunRunner(tx), { entity: name, text: 'identical text', type: 'insight', source: 'capture', entityType: 'test' });
      const b = await remember(bunRunner(tx), { entity: name, text: 'identical text', type: 'insight', source: 'capture' });
      expect(b.deduped).toBe(true);
      expect(b.id).toBe(a.id);
    });
  });

  it('hash normalization ignores case, whitespace and trailing punctuation', () => {
    expect(normalizeForHash('Hello   World.')).toBe(normalizeForHash('hello world'));
    expect(contentHash(1, 'A b', 'insight')).toBe(contentHash(1, 'a  B', 'insight'));
    expect(contentHash(1, 'x', 'insight')).not.toBe(contentHash(2, 'x', 'insight')); // entity-scoped
  });
});

dbDescribe('remember() - observation_index is race-safe', () => {
  it('assigns sequential indexes computed inside the INSERT', async () => {
    await inRollback(async (tx) => {
      const name = uniqueName('idx');
      const a = await remember(bunRunner(tx), { entity: name, text: 'one', type: 'insight', source: 'capture', entityType: 'test' });
      const b = await remember(bunRunner(tx), { entity: name, text: 'two', type: 'insight', source: 'capture' });
      const rows = await tx`SELECT id, observation_index FROM observations WHERE id IN (${a.id}, ${b.id}) ORDER BY observation_index`;
      expect(rows.length).toBe(2);
      expect(rows[1].observation_index).toBe(rows[0].observation_index + 1);
    });
  });
});

dbDescribe('remember() - embedding policy', () => {
  it('DEFERS embedding for capture-sourced writes (hot path stays fast)', async () => {
    await inRollback(async (tx) => {
      const r = await remember(bunRunner(tx), { entity: uniqueName('emb'), text: 'deferred embed', type: 'status', source: 'capture', entityType: 'test' });
      expect(r.embeddingState).toBe('deferred');
      const [row] = await tx`SELECT embedding, embedding_model FROM observations WHERE id = ${r.id}`;
      expect(row.embedding).toBeNull();
      expect(row.embedding_model).toBeNull();
    });
  });

  it('reports embeddingState honestly for agent writes (inline when the embedding service is up, failed when not)', async () => {
    await inRollback(async (tx) => {
      const r = await remember(bunRunner(tx), { entity: uniqueName('embi'), text: 'inline embed attempt', type: 'insight', source: 'agent', entityType: 'test' });
      expect(['inline', 'failed']).toContain(r.embeddingState); // never silently "fine"
      const [row] = await tx`SELECT embedding, embedding_model, embedding_dim FROM observations WHERE id = ${r.id}`;
      if (r.embeddingState === 'inline') {
        expect(row.embedding).not.toBeNull();
        expect(row.embedding_model).toBe(embedModel()); // vector-space provenance: the configured model
        expect(row.embedding_dim).toBe(768);
      } else {
        expect(row.embedding).toBeNull();
      }
    });
  });
});

dbDescribe('remember() - alias resolution (entity-first)', () => {
  it('resolves a registered alias to the canonical entity instead of minting a fork', async () => {
    await inRollback(async (tx) => {
      const canonical = uniqueName('canon');
      const alias = uniqueName('nickname');
      const first = await remember(bunRunner(tx), {
        entity: canonical, text: 'canonical seed', type: 'insight', source: 'capture', entityType: 'test',
      });
      await tx`INSERT INTO entity_aliases (alias, entity_id, source, note) VALUES (${alias}, ${first.entityId}, 'manual', 'test')`;
      const r = await remember(bunRunner(tx), {
        entity: alias, text: 'written under the alias', type: 'insight', source: 'capture', entityType: 'test',
      });
      expect(r.entityId).toBe(first.entityId); // resolved, not forked
      expect(r.entityCreated).toBe(false);
      const [fork] = await tx`SELECT id FROM entities WHERE lower(name) = lower(${alias})`;
      expect(fork).toBeUndefined(); // no entity was minted under the alias name
    });
  });

  it('alias matching is case-insensitive, same contract as entity names', async () => {
    await inRollback(async (tx) => {
      const canonical = uniqueName('canon2');
      const alias = uniqueName('MiXeDcAsE');
      const first = await remember(bunRunner(tx), {
        entity: canonical, text: 'seed', type: 'insight', source: 'capture', entityType: 'test',
      });
      await tx`INSERT INTO entity_aliases (alias, entity_id) VALUES (${alias}, ${first.entityId})`;
      const r = await remember(bunRunner(tx), {
        entity: alias.toUpperCase(), text: 'upper-cased alias write', type: 'insight', source: 'capture', entityType: 'test',
      });
      expect(r.entityId).toBe(first.entityId);
    });
  });

  it('an exact entity name WINS over an alias (entity-first order)', async () => {
    await inRollback(async (tx) => {
      const canonical = uniqueName('canon3');
      const contested = uniqueName('contested');
      const first = await remember(bunRunner(tx), {
        entity: canonical, text: 'seed', type: 'insight', source: 'capture', entityType: 'test',
      });
      await tx`INSERT INTO entity_aliases (alias, entity_id) VALUES (${contested}, ${first.entityId})`;
      // A raw insert bypasses the no-shadow trigger's protection window (the trigger guards
      // alias creation, not later entity creation) - exactly the stray case entity-first
      // resolution must handle deterministically.
      const [late] = await tx`INSERT INTO entities (name, entity_type, source_type, observation_count, metadata)
        VALUES (${contested}, 'test', 'agent', 0, '{}'::jsonb) RETURNING id`;
      const r = await remember(bunRunner(tx), {
        entity: contested, text: 'contested name write', type: 'insight', source: 'capture', entityType: 'test',
      });
      expect(r.entityId).toBe(late.id);        // the exact entity wins...
      expect(r.entityId).not.toBe(first.entityId); // ...not the alias target
    });
  });

  it('the no-shadow trigger rejects an alias equal to an existing entity name', async () => {
    // Runs on the PLAIN connection, not inRollback: an error raised inside bun's
    // pg.begin() did not surface to the awaiting statement when this was written (the
    // rejects-assertion hung to test-timeout), while the same error on a plain
    // connection is a clean PostgresError. The failed INSERT persists nothing; the
    // throwaway entity is removed in finally (an empty just-created test row, not
    // memory content).
    const name = uniqueName('shadow');
    const [ent] = await pg`INSERT INTO entities (name, entity_type, source_type, observation_count, metadata)
      VALUES (${name}, 'test', 'agent', 0, '{}'::jsonb) RETURNING id`;
    try {
      let threw = '';
      try {
        await pg`INSERT INTO entity_aliases (alias, entity_id) VALUES (${name}, ${ent.id})`;
      } catch (e) {
        threw = String(e);
      }
      expect(threw).toMatch(/shadows an existing entity name/);
    } finally {
      await pg`DELETE FROM entities WHERE id = ${ent.id} AND name = ${name}`;
    }
  });
});
