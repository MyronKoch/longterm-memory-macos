/**
 * reads.ts - record that observations were SERVED.
 *
 * WHY THIS EXISTS. Without a read log, "is this memory store earning its keep" cannot
 * be answered: every judgement about memory volume describes only the WRITE side, and
 * a retention decision made without read data is a guess with a number attached.
 *
 * EVERY READ PATH CALLS THIS. Instrumenting only one would not merely undercount, it
 * would misattribute: the log would report a barely-read store in an authoritative voice.
 *
 * IT FAILS OPEN, ALWAYS, AND THAT IS THE WHOLE CONTRACT. Telemetry about memory
 * must never be able to break a read of memory. Every error is swallowed; the
 * worst outcome of a broken log is a gap in the log. Callers do not await it for
 * correctness and must not branch on its result.
 */
import type { SqlRunner } from './remember';

/** Which read path served the rows. The column is free text. */
export type Reader = 'mcp-search' | 'retrieve-hook' | 'dashboard' | 'worker' | 'sdk' | 'project-brief';

export interface RecordReadsInput {
  /** Observation ids that were actually RETURNED to a caller - not rows scanned. */
  ids: number[];
  reader: Reader;
  /** The query that surfaced them, when the path has one. Truncated to 500 chars. */
  query?: string;
  /** Machine name; the corpus is per-machine, so a pooled log needs it. */
  machine?: string;
  /** Session uuid of the conversation that was shown these rows, when the caller has
   *  one. Anything not uuid-shaped is dropped. */
  sessionId?: string;
}

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_QUERY_CHARS = 500;
/** A single retrieve-hook injection or search page. Anything larger is a bulk scan,
 *  not a retrieval, and logging it would drown the signal it exists to produce. */
const MAX_IDS_PER_CALL = 200;

/**
 * Append one row per served observation. Returns the number of rows logged, which
 * is for TESTS and diagnostics only - a caller that changes behaviour on this
 * return value has made memory depend on its own telemetry.
 */
export async function recordReads(run: SqlRunner, input: RecordReadsInput): Promise<number> {
  try {
    const ids = (input.ids ?? [])
      .filter((n) => Number.isInteger(n) && n > 0)
      .slice(0, MAX_IDS_PER_CALL);
    if (ids.length === 0) return 0;

    const query = input.query ? input.query.slice(0, MAX_QUERY_CHARS) : null;
    const machine = input.machine ?? process.env.LTM_MACHINE ?? null;

    // One statement, unnest'd: a per-id round trip on a read path would make the
    // log's cost scale with result size, which is exactly when a search is slowest.
    // result_rank is the id's position as RETURNED, so relevance order survives.
    //
    // The ids go over as a Postgres ARRAY LITERAL STRING, not a JS array, and that
    // is load-bearing. Bun's SQL driver does not marshal a JS number array into
    // int[]: it throws. Because this function fails open, that would not surface as
    // an error anywhere: the search would keep working and the log would simply stay
    // empty, forever. A literal string is marshalled identically by every driver.
    const idList = `{${ids.join(',')}}`;
    const sessionId = input.sessionId && SESSION_UUID.test(input.sessionId) ? input.sessionId : null;
    const legacy = () => run(
      `INSERT INTO observation_reads (observation_id, reader, query, result_rank, machine)
       SELECT v.id, $2, $3, v.ord, $4
       FROM unnest($1::int[]) WITH ORDINALITY AS v(id, ord)`,
      [idList, input.reader, query, machine],
    );
    if (!sessionId) { await legacy(); return ids.length; }
    try {
      await run(
        `INSERT INTO observation_reads (observation_id, reader, query, result_rank, machine, session_id)
         SELECT v.id, $2, $3, v.ord, $4, $5
         FROM unnest($1::int[]) WITH ORDINALITY AS v(id, ord)`,
        [idList, input.reader, query, machine, sessionId],
      );
    } catch {
      // An older database has no session_id column. Without this
      // retry, passing a session id would make the fail-open contract log NOTHING there.
      await legacy();
    }
    return ids.length;
  } catch {
    // Deliberately silent. A read must not fail, slow down, or emit noise because
    // its logging failed - including when observation_reads does not exist yet in
    // an older database.
    return 0;
  }
}
