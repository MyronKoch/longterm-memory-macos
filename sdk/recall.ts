/**
 * recall.ts - the recall() read surface.
 *
 * Ties the pure ranking core (ranking.ts) and the controlled vocab (vocab.ts) to
 * PostgreSQL + pgvector. Read-only. Candidate-gather (exact-entity ∪ semantic top-K)
 * → real cosine for every candidate → scoreObservation() → typed results.
 *
 * Forgotten memories (metadata.forgotten = true, set by forget.ts) are never returned.
 *
 * CLI:  bun run sdk/recall.ts "<query>" [--entity <name>] [--limit N] [--type <t>]
 */

import { SQL } from 'bun';
import { hostname, userInfo } from 'node:os';
import { normalizeType, type MemoryType, type MemorySource } from './vocab';
import { recordReads } from './reads';
import { rankCandidates, type Candidate, type RankWeights } from './ranking';
import { embed } from './embed';
import { NOT_FORGOTTEN } from './forget';

const GATHER_MULTIPLIER = 8; // K = limit×8: a thinner gather starves the ranker when most rows are short-lived status notes

/** The slice of Bun's SQL client recall() needs. A transaction handle or a reserved
 *  connection satisfies it too, which is how the tests run inside a rollback. */
export type RecallDb = Pick<InstanceType<typeof SQL>, 'unsafe'>;

/** Which machine served these rows: LTM_MACHINE if set, else the short hostname. */
function localMachine(): string | undefined {
  return process.env.LTM_MACHINE || hostname().split('.')[0].toLowerCase() || undefined;
}

export interface RecallInput {
  query: string;
  entity?: string;
  limit?: number;
  type?: MemoryType;
  source?: MemorySource;
  tags?: string[];
  minImportance?: number;
  includeArchive?: boolean;
  halfLifeDays?: number | Partial<Record<MemoryType, number>>;
  weights?: RankWeights;
  now?: number;
  /** A query vector the caller already computed with embed(). `null` means the caller
   *  tried and the embedding service did not answer; leave it undefined to have recall()
   *  embed the query itself. Lets a caller know (and report) whether the search was
   *  by meaning, without embedding twice. */
  queryEmbedding?: number[] | null;
  /** Default true. false = do NOT log these results to observation_reads, because the
   *  caller will log only what it actually delivers (a caller that trims the results
   *  afterwards would otherwise log ids nobody saw). A caller that passes false owns
   *  the logging: call recordReads() with the ids it delivered, or the reads are lost. */
  logReads?: boolean;
}

export interface RecallResult {
  id: number;
  entityName: string;
  text: string;
  type: MemoryType;
  source: string;
  importance: number;
  createdAt: string;
  score: number;
  components: { sim: number; recency: number; importance: number };
}

interface Row {
  id: number;
  observation_text: string;
  observation_type: string | null;
  source_type: string | null;
  importance: number | null;
  created_at: string;
  entity_name: string;
  tags: string[] | null;
  similarity: number | null;
  match_type: 'exact' | 'semantic';
}

export async function recall(pg: RecallDb, input: RecallInput): Promise<RecallResult[]> {
  const limit = input.limit ?? 7;
  const K = limit * GATHER_MULTIPLIER;
  const table = input.includeArchive ? 'all_observations' : 'observations';

  const qvec = input.queryEmbedding !== undefined ? input.queryEmbedding : await embed(input.query);
  const queryEmbeddable = qvec != null;
  const vec = qvec ? `[${qvec.join(',')}]` : null;

  const rows: Row[] = [];

  // ── semantic gather (top-K by cosine) ──
  if (vec) {
    const sem = await pg.unsafe(
      `SELECT o.id, o.observation_text, o.observation_type, o.source_type, o.importance,
              o.created_at, e.name AS entity_name, o.tags,
              1 - (o.embedding <=> $1::vector) AS similarity, 'semantic' AS match_type
       FROM ${table} o JOIN entities e ON o.entity_id = e.id
       WHERE o.embedding IS NOT NULL AND ${NOT_FORGOTTEN}
       ORDER BY o.embedding <=> $1::vector
       LIMIT $2`,
      [vec, K]
    );
    rows.push(...(sem as Row[]));
  }

  // ── exact-entity gather (candidate mechanism + boost; real cosine still computed) ──
  if (input.entity) {
    const ex = await pg.unsafe(
      `SELECT o.id, o.observation_text, o.observation_type, o.source_type, o.importance,
              o.created_at, e.name AS entity_name, o.tags,
              ${vec ? `1 - (o.embedding <=> $2::vector)` : `NULL`} AS similarity, 'exact' AS match_type
       FROM ${table} o JOIN entities e ON o.entity_id = e.id
       WHERE e.name ILIKE $1 AND ${NOT_FORGOTTEN}
       LIMIT ${K}`,
      vec ? [input.entity, vec] : [input.entity]
    );
    rows.push(...(ex as Row[]));
  }

  // ── map → Candidate, applying optional filters ──
  const candidates: (Candidate & { _row: Row })[] = [];
  for (const r of rows) {
    const type = normalizeType(r.observation_type) ?? 'insight';
    if (input.type && type !== input.type) continue;
    if (input.source && r.source_type !== input.source) continue;
    if (input.minImportance != null && (r.importance ?? 0.5) < input.minImportance) continue;
    if (input.tags && input.tags.length && !(r.tags ?? []).some((t) => input.tags!.includes(t))) continue;
    candidates.push({
      id: r.id,
      matchType: r.match_type,
      similarity: r.similarity,
      importance: r.importance,
      createdAt: r.created_at,
      type,
      _row: r,
    });
  }

  const ranked = rankCandidates(candidates, {
    now: input.now,
    weights: input.weights,
    halfLifeDays: input.halfLifeDays,
    queryEmbeddable,
  }, limit);

  const results = ranked.map(({ candidate, score, components }) => {
    const r = (candidate as Candidate & { _row: Row })._row;
    return {
      id: r.id,
      entityName: r.entity_name,
      text: r.observation_text,
      type: candidate.type,
      source: r.source_type ?? 'unknown',
      importance: r.importance ?? 0.5,
      createdAt: r.created_at,
      score,
      components,
    };
  });

  // Log what was SERVED, never what was gathered. `rows` above holds up to
  // limit x GATHER_MULTIPLIER candidates - logging those would record a scan and
  // drown the signal this table exists to produce. `results` is the returned set,
  // in relevance order, so result_rank is meaningful.
  //
  // Not awaited for correctness and never branched on: recordReads fails open by
  // contract, and a recall must not slow down or break because its telemetry did.
  // Adapter inlined rather than importing bunRunner from remember.ts: the read
  // surface must not depend on the write surface.
  if (input.logReads === false) return results;
  await recordReads((text, params) => pg.unsafe(text, params as any[]) as Promise<any[]>, {
    ids: results.map((r) => r.id),
    reader: 'sdk',
    query: input.query,
    machine: localMachine(),
  });

  return results;
}

// ── CLI for manual validation ──
if (import.meta.main) {
  const args = process.argv.slice(2);
  const query = args.find((a) => !a.startsWith('--')) ?? '';
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (!query) {
    console.error('usage: bun run sdk/recall.ts "<query>" [--entity <name>] [--limit N] [--type <t>]');
    process.exit(1);
  }
  const pg = new SQL({
    hostname: process.env.LTM_PG_HOST || 'localhost',
    port: Number(process.env.LTM_PG_PORT || 5432),
    database: process.env.LTM_PG_DATABASE || 'longterm_memory',
    username: process.env.LTM_PG_USER || userInfo().username,
    password: process.env.LTM_PG_PASSWORD || '',
  });
  const results = await recall(pg, {
    query,
    entity: flag('entity'),
    limit: flag('limit') ? Number(flag('limit')) : 7,
    type: flag('type') as MemoryType | undefined,
  });
  for (const r of results) {
    console.log(
      `[${r.score.toFixed(3)}] (${r.type}, ${Math.round((Date.now() - new Date(r.createdAt).getTime()) / 86400000)}d, ` +
        `sim=${r.components.sim.toFixed(2)} rec=${r.components.recency.toFixed(2)} imp=${r.components.importance.toFixed(2)}) ` +
        `[${r.entityName}] ${r.text.slice(0, 90).replace(/\s+/g, ' ')}`
    );
  }
  await pg.close();
}
