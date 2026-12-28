/**
 * backlog.ts - embed the memories that have no embedding yet.
 *
 * remember() saves a memory even when the embedding service does not answer (the memory
 * matters more than its vector), and leaves the embedding NULL. Until something fills it
 * in, search by meaning cannot find that memory. This is the something: a scheduled job
 * runs it, and it is safe to run at any time, any number of times.
 *
 *   - Active memories only, oldest first. Forgotten ones are skipped: they are hidden
 *     from search, so a vector for them is wasted work.
 *   - The embedding service is probed ONCE before any row is touched. If it does not
 *     answer, nothing is attempted and the result says `skipped`: a service that is
 *     simply not running yet is not a failure of every row.
 *   - A row whose own embedding fails is counted and left NULL for the next run.
 *   - Only the four embedding columns are written, and only while the embedding is still
 *     NULL, so two runs at once cannot overwrite each other.
 */
import type { SqlRunner } from './remember';
import { embed, embedModel, EMBED_DIM } from './embed';
import { NOT_FORGOTTEN } from './forget';

export const BACKLOG_DEFAULT_LIMIT = 200;
const BATCH_SIZE = 25;

export interface BacklogResult {
  /** True when the embedding service did not answer the probe; no row was attempted. */
  skipped: boolean;
  embedded: number;
  failed: number;
  /** Active, not forgotten memories still without an embedding after this run. */
  remaining: number;
}

const PENDING = `o.embedding IS NULL AND ${NOT_FORGOTTEN}`;

async function countRemaining(run: SqlRunner): Promise<number> {
  const [row] = await run(`SELECT count(*) AS n FROM observations o WHERE ${PENDING}`, []);
  return Number(row?.n ?? 0);
}

export async function embedBacklog(run: SqlRunner, opts: { limit?: number } = {}): Promise<BacklogResult> {
  const limit = Math.max(0, Math.trunc(opts.limit ?? BACKLOG_DEFAULT_LIMIT));
  const before = await countRemaining(run);
  if (before === 0 || limit === 0) return { skipped: false, embedded: 0, failed: 0, remaining: before };

  if (!(await embed('embedding service probe'))) {
    return { skipped: true, embedded: 0, failed: 0, remaining: before };
  }

  let embedded = 0;
  let failed = 0;
  // Keyset paging on (created_at, id): a row that fails stays NULL, so paging by
  // "still NULL" alone would fetch the same failing rows forever.
  let afterCreated: string | null = null;
  let afterId = 0;
  while (embedded + failed < limit) {
    const want = Math.min(BATCH_SIZE, limit - embedded - failed);
    const rows = await run(
      `SELECT o.id, o.observation_text, o.created_at::text AS created_key
       FROM observations o
       WHERE ${PENDING}
         AND ($1::text IS NULL OR (o.created_at, o.id) > ($1::timestamp, $2::int))
       ORDER BY o.created_at, o.id
       LIMIT $3`,
      [afterCreated, afterId, want],
    );
    if (rows.length === 0) break;

    for (const row of rows) {
      afterCreated = row.created_key;
      afterId = row.id;
      const vector = await embed(String(row.observation_text ?? ''));
      if (!vector) {
        failed++;
        continue;
      }
      const updated = await run(
        `UPDATE observations
         SET embedding = $2::vector, embedding_model = $3, embedding_dim = $4, embedded_at = now()
         WHERE id = $1 AND embedding IS NULL
         RETURNING id`,
        [row.id, `[${vector.join(',')}]`, embedModel(), EMBED_DIM],
      );
      // No row back means another run embedded it first. Not a failure, and not ours.
      if (updated.length > 0) embedded++;
    }
  }

  return { skipped: false, embedded, failed, remaining: await countRemaining(run) };
}

/** The one-line summary a scheduled job prints and stores. */
export function backlogLine(r: BacklogResult): string {
  return r.skipped
    ? `SKIP embedder unreachable remaining=${r.remaining}`
    : `OK embedded=${r.embedded} failed=${r.failed} remaining=${r.remaining}`;
}
