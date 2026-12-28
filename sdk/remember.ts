/**
 * remember.ts - the remember() write surface.
 *
 * The load-bearing rule: **entity is mandatory and always resolved to a non-NULL id.**
 *
 * Why this exists: writers that INSERT with raw SQL have no entity enforcement, and a
 * long-running store accumulated hundreds of memories filed under nothing (dozens a day,
 * and rising). A chunker then copied each one's NULL entity into every chunk it made.
 * Re-filing them by hand is a treadmill; the write path has to refuse the bad write in
 * the first place.
 *
 * Deliberately NOT here:
 *   - semantic (cosine) dedupe. Only exact-hash idempotency: a heuristic that decides
 *     "this write does not matter" silently drops memories.
 */

import { createHash } from 'node:crypto';
import { normalizeSource, normalizeType, SOURCES, TYPES, type MemorySource, type MemoryType } from './vocab';
import { embed, EMBED_DIM, EMBED_MODEL } from './embed';

export { EMBED_DIM, EMBED_MODEL } from './embed';

/**
 * Minimal database interface: run a parameterized statement, get rows back.
 *
 * remember() is deliberately client-agnostic. The enforcement rules below (entity mandatory,
 * closed vocab, length guard, atomic index) must have exactly ONE implementation, whatever
 * database client the caller uses: a second copy of "entity is mandatory" would eventually
 * drift from the first. One core, one small adapter per client.
 */
export type SqlRunner = (text: string, params: unknown[]) => Promise<any[]>;

/**
 * Render a JS array as a Postgres array literal: `{a,b,"c,d"}`.
 *
 * Quoting rule per PG's array-literal grammar: an element must be double-quoted
 * if it is empty, contains `{ } , " \` or whitespace, or spells `NULL`; inside
 * quotes, `"` and `\` are backslash-escaped. Getting this wrong does not error,
 * it silently mis-splits an element into two, so it is done once here rather
 * than at each call site.
 */
export function toPgArrayLiteral(arr: readonly unknown[]): string {
  const parts = arr.map((el) => {
    if (el === null || el === undefined) return 'NULL';
    const s = String(el);
    const needsQuote = s === '' || /^NULL$/i.test(s) || /[{},"\\\s]/.test(s);
    return needsQuote ? `"${s.replace(/(["\\])/g, '\\$1')}"` : s;
  });
  return `{${parts.join(',')}}`;
}

/**
 * Adapter for Bun's built-in SQL client (the MCP server, scripts and tests, including a
 * `begin()` transaction handle or a reserved connection).
 *
 * ARRAY PARAMETERS ARE CONVERTED HERE, and that is the whole reason this is not a
 * one-liner. Bun's client does not turn a JS array into a Postgres array: it stringifies,
 * so `['a','b']` arrives as the bare text `a,b` and Postgres rejects it with
 * `malformed array literal`. Converting in the adapter means no caller hand-formats arrays.
 */
export function bunRunner(sql: { unsafe: (q: string, p?: any[]) => Promise<any> }): SqlRunner {
  return async (text, params) => {
    const marshalled = (params as unknown[]).map((p) => (Array.isArray(p) ? toPgArrayLiteral(p) : p));
    const rows = await sql.unsafe(text, marshalled as any[]);
    return Array.isArray(rows) ? rows : [];
  };
}

export const MAX_TEXT_LENGTH = 800;
/** Sources embedded inline at write time; the rest are left for the embeddings backfill. */
const INLINE_EMBED_SOURCES: ReadonlySet<MemorySource> = new Set<MemorySource>(['agent', 'curated']);

export interface RememberInput {
  entity: string;
  text: string;
  type: MemoryType | string;
  source?: MemorySource | string;
  importance?: number;
  tags?: string[];
  entityType?: string;
  contentForm?: string;
  metadata?: Record<string, unknown>;
  /** Exact content-hash idempotency. Default true. This is NOT heuristic dedupe - identical text only. */
  dedupe?: boolean;
}

export type EmbeddingState = 'inline' | 'deferred' | 'failed';

export interface RememberResult {
  id: number;
  entityId: number;
  entityCreated: boolean;
  deduped: boolean;
  embeddingState: EmbeddingState;
}

export class RememberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RememberError';
  }
}

/** Pinned so the same text always hashes the same way. Changing this invalidates existing hashes. */
export function normalizeForHash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.,;:!?]+$/, '');
}

export function contentHash(entityId: number, text: string, type: MemoryType): string {
  return createHash('sha256').update(`${entityId}|${normalizeForHash(text)}|${type}`).digest('hex');
}

/**
 * The single INSERT. Shared by remember() and rememberChunk() deliberately: a second copy
 * of this statement is how one writer ended up storing double-encoded metadata and another
 * storing none. If you are adding a third writer, call this; do not paste it.
 *
 * `observation_index` is computed INSIDE the statement; an app-side max+1
 * read-modify-write races under concurrent writers.
 */
async function insertObservation(
  run: SqlRunner,
  p: {
    entityId: number;
    text: string;
    source: MemorySource;
    type: MemoryType;
    importance: number;
    tags: string[] | null;
    metadata: Record<string, unknown>;
    hash: string | null;
    vector: number[] | null;
    /** Bump entities.observation_count IN THE SAME STATEMENT as the insert. remember()
     *  passes true; rememberChunk() passes false (chunks never counted, unchanged). */
    bumpCounter: boolean;
  }
): Promise<{ id: number; deduped: boolean }> {
  // ATOMIC INSERT + COUNTER BUMP, as ONE statement. As two statements (insert, then
  // `UPDATE entities ... + 1`), a caller that gives up between them (a timeout wrapper
  // that rejects but cannot cancel the in-flight call) leaves a row the counter never
  // saw. A data-modifying CTE commits both or neither. A dedupe (ON CONFLICT -> no row)
  // bumps nothing, because the UPDATE keys off the INSERT's RETURNING.
  const bumpCte = p.bumpCounter
    ? `, bump AS (UPDATE entities SET observation_count = observation_count + 1
                  WHERE id = (SELECT entity_id FROM ins))`
    : '';
  const [row] = await run(
    `WITH ins AS (
     INSERT INTO observations (
       entity_id, observation_text, observation_index, source_type, observation_type,
       importance, tags, metadata, content_hash, embedding, embedding_model, embedding_dim, embedded_at
     )
     SELECT $1, $2, COALESCE(MAX(observation_index), 0) + 1, $3, $4,
            $5, $6, $7::jsonb, $8, $9::vector, $10, $11, $12
     FROM observations WHERE entity_id = $1
     ON CONFLICT (content_hash) WHERE content_hash IS NOT NULL DO NOTHING
     RETURNING id, entity_id
     )${bumpCte}
     SELECT id FROM ins`,
    [
      // `metadata` is passed as a NATIVE OBJECT, not JSON.stringify'd. With Bun's client
      // a stringified value bound to a ::jsonb param is stored as a jsonb STRING, so
      // `metadata->>'writer_id'` reads NULL and the column is unqueryable. A native
      // object is stored as a jsonb OBJECT.
      p.entityId, p.text, p.source, p.type,
      p.importance, p.tags, p.metadata, p.hash,
      p.vector ? `[${p.vector.join(',')}]` : null,
      p.vector ? EMBED_MODEL : null, p.vector ? EMBED_DIM : null, p.vector ? new Date() : null,
    ]
  );

  // No row means the partial unique index rejected a concurrent identical write - we lost
  // the race. That is a successful dedupe, not a failure: return the row that won.
  if (!row) {
    if (!p.hash) throw new RememberError('insert returned no row');
    const [existing] = await run(`SELECT id FROM observations WHERE content_hash = $1 LIMIT 1`, [p.hash]);
    if (!existing) throw new RememberError('insert conflicted but the conflicting row could not be found');
    return { id: existing.id, deduped: true };
  }
  return { id: row.id, deduped: false };
}

/**
 * Write one observation. Rejects (throws RememberError) rather than writing something wrong:
 * an unresolvable entity, an out-of-vocab type/source, or over-long text are all caller bugs
 * and must fail loud - never a silent partial write.
 */
export async function remember(run: SqlRunner, input: RememberInput): Promise<RememberResult> {
  // ── 1. Validate the closed vocab. Unknown → normalize, else reject with the valid set. ──
  const type = normalizeType(input.type);
  if (!type) {
    throw new RememberError(`type '${input.type}' is not in the controlled vocabulary. Valid: ${TYPES.join(', ')}`);
  }
  const source = normalizeSource(input.source ?? 'agent');
  if (!source) {
    throw new RememberError(`source '${input.source}' is not in the controlled vocabulary. Valid: ${SOURCES.join(', ')}`);
  }

  // ── 2. Entity is mandatory. No default, no fallback bucket, no NULL. ──
  const entityName = (input.entity ?? '').trim();
  if (!entityName) {
    throw new RememberError('entity is required - remember() never writes a memory that is filed under nothing');
  }

  // ── 3. Length guard. No auto-chunk on the write path: chunking there rewrote source_type
  //       and archived originals, which made source_type useless for telling writers apart. ──
  const text = input.text ?? '';
  if (!text.trim()) throw new RememberError('text is required and cannot be blank');
  if (text.length >= MAX_TEXT_LENGTH) {
    throw new RememberError(
      `text is ${text.length} chars; split into observations under ${MAX_TEXT_LENGTH}. remember() does not auto-chunk.`
    );
  }

  const importance = input.importance ?? 0.7;
  if (importance < 0 || importance > 1) throw new RememberError(`importance must be 0..1, got ${importance}`);

  // ── 4. Resolve the entity: exact name → alias → get-or-create. ──
  // ENTITY-FIRST, by design: an existing exact name NEVER changes meaning; an alias only
  // catches a name that would otherwise mint a NEW entity (the silent fork: "Acme Corp"
  // filed beside "acme-corp"). Adding an alias is therefore safe by default: it can
  // only redirect would-be forks, never rebind live names.
  let entityId: number;
  let entityCreated = false;
  const [exact] = await run(
    `SELECT id FROM entities WHERE lower(name) = lower($1) LIMIT 1`,
    [entityName]
  );
  if (exact) {
    entityId = exact.id;
  } else {
    // 4b. Alias lookup. An older database may not have the table, so probe for it with
    // to_regclass - which returns NULL instead of erroring, and therefore cannot poison
    // a caller's transaction the way a caught "relation does not exist" would (an error
    // inside a transaction aborts it; every later statement then fails).
    let aliasHit: { entity_id: number } | undefined;
    const [reg] = await run(`SELECT (to_regclass('entity_aliases') IS NOT NULL) AS present`, []);
    if (reg?.present) {
      [aliasHit] = await run(
        `SELECT entity_id FROM entity_aliases WHERE lower(alias) = lower($1) LIMIT 1`,
        [entityName]
      );
    } else {
      console.error('[remember] entity_aliases table missing; alias resolution skipped');
    }
    if (aliasHit) {
      entityId = aliasHit.entity_id;
    } else {
      // 4c. Get-or-create. ON CONFLICT keeps this race-free
      // (concurrent remember('Foo')/remember('foo') converge instead of case-duplicating).
      // `xmax = 0` distinguishes a fresh INSERT from a conflict-update.
      const [ent] = await run(
        `INSERT INTO entities (name, entity_type, source_type, observation_count, metadata)
         VALUES ($1, $2, $3, 0, '{}'::jsonb)
         ON CONFLICT (lower(name)) DO UPDATE SET name = entities.name
         RETURNING id, (xmax = 0) AS created`,
        [entityName, input.entityType ?? 'concept', source]
      );
      if (!ent) throw new RememberError(`failed to resolve entity '${entityName}'`);
      entityId = ent.id;
      entityCreated = ent.created === true;
    }
  }

  // ── 5. Exact-hash idempotency.
  // dedupe:false writes a NULL hash, which the partial unique index ignores - an explicit
  // opt-out stays unconstrained. The SELECT here is only a fast path (it avoids paying for an
  // embedding on an obvious repeat); the real guarantee is the ON CONFLICT in step 7, because
  // check-then-insert is a TOCTOU race that two concurrent identical writes will lose. ──
  const hash = input.dedupe === false ? null : contentHash(entityId, text, type);
  if (hash) {
    const [dup] = await run(`SELECT id FROM observations WHERE content_hash = $1 LIMIT 1`, [hash]);
    if (dup) {
      return { id: dup.id, entityId, entityCreated, deduped: true, embeddingState: 'deferred' };
    }
  }

  // ── 6. Embed by policy: agent/curated inline so a deliberate write is
  //       instantly searchable; capture/import deferred to the backfill (hot path + bulk).
  //       A deferred/failed embedding is REPORTED, never silently swallowed. ──
  let vector: number[] | null = null;
  let embeddingState: EmbeddingState = 'deferred';
  if (INLINE_EMBED_SOURCES.has(source)) {
    vector = await embed(text);
    embeddingState = vector ? 'inline' : 'failed';
    if (!vector) {
      console.error(
        `[remember] embed failed for entity='${entityName}' (source=${source}); row stored with NULL embedding and left for backfill`
      );
    }
  }

  const metadata = { ...(input.metadata ?? {}) };
  if (input.contentForm) metadata.content_form = input.contentForm;

  // ── 7. Insert (shared with rememberChunk - see insertObservation). ──
  const { id, deduped } = await insertObservation(run, {
    entityId, text, source, type, importance,
    tags: input.tags ?? null, metadata, hash, vector,
    // ── 8. The counter bump rides INSIDE the insert statement (see insertObservation):
    //       atomic with the row, so no caller abandonment can split them. ──
    bumpCounter: true,
  });
  if (deduped) return { id, entityId, entityCreated, deduped: true, embeddingState };

  return { id, entityId, entityCreated, deduped: false, embeddingState };
}

// ---------------------------------------------------------------------------
// rememberChunk() - the chunker's write surface
// ---------------------------------------------------------------------------

export interface RememberChunkInput {
  /** The observation being split. Recorded in metadata.chunk so a chunk can find its origin. */
  parentId: number;
  /** The PARENT's entity, already resolved. Mandatory: a NULL here is the orphan bug. */
  entityId: number;
  /** Chunk text. Deliberately NOT length-guarded - see the note below. */
  text: string;
  /** 1-based position and total, for metadata.chunk = {parent_id, n, of}. */
  n: number;
  of: number;
  /** INHERITED from the parent, not invented. */
  source: MemorySource | string;
  type: MemoryType | string;
  importance?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Write one chunk of a split observation.
 *
 * WHY THIS EXISTS RATHER THAN JUST CALLING remember(). remember() REJECTS text at
 * 800 chars and refuses to auto-chunk, on purpose. But a chunk is already the PRODUCT
 * of a split, so applying that cap to it would mean re-chunking chunks. This is the
 * length exemption, and nothing else is relaxed.
 *
 * WHAT IT FIXES. A chunker that names only a few columns in its INSERT makes every chunk
 * lose its parent's type, importance and tags, and gives it no idempotency key.
 * `importance` is a ranking input and `observation_type` selects the recency half-life,
 * so such chunks cannot be ranked or aged correctly. Inheriting them is the point.
 *
 * PROVENANCE, not overwrite: `source` is the PARENT's, so a chunk of a curated memory
 * still reads as curated. The fact that it is a chunk lives in metadata.chunk.
 *
 * Embedding is always DEFERRED here. Chunking is a bulk background pass; paying an
 * inline embed per chunk would make a 30-chunk observation 30 sequential HTTP calls.
 */
export async function rememberChunk(
  run: SqlRunner,
  input: RememberChunkInput
): Promise<{ id: number; deduped: boolean }> {
  const type = normalizeType(input.type);
  if (!type) {
    throw new RememberError(`type '${input.type}' is not in the controlled vocabulary. Valid: ${TYPES.join(', ')}`);
  }
  const source = normalizeSource(input.source);
  if (!source) {
    throw new RememberError(`source '${input.source}' is not in the controlled vocabulary. Valid: ${SOURCES.join(', ')}`);
  }
  // Entity stays MANDATORY. The chunker's original sin was faithfully copying a
  // parent's NULL entity_id into every derived chunk, turning one orphan into N -
  // so this is the one guard that must be stricter here, not looser.
  if (!Number.isInteger(input.entityId) || input.entityId <= 0) {
    throw new RememberError(
      `rememberChunk requires the parent's resolved entityId (got ${input.entityId}); a chunk may never inherit a NULL entity`
    );
  }
  const text = input.text ?? '';
  if (!text.trim()) throw new RememberError('chunk text is required and cannot be blank');

  const importance = input.importance ?? 0.7;
  if (importance < 0 || importance > 1) throw new RememberError(`importance must be 0..1, got ${importance}`);

  // Hashed like any other write, so re-running the chunker is idempotent instead of
  // re-emitting the same chunks.
  const hash = contentHash(input.entityId, text, type);

  return insertObservation(run, {
    entityId: input.entityId,
    text,
    source,
    type,
    importance,
    tags: input.tags ?? null,
    metadata: { ...(input.metadata ?? {}), chunk: { parent_id: input.parentId, n: input.n, of: input.of } },
    hash,
    vector: null,
    bumpCounter: false,
  });
}
