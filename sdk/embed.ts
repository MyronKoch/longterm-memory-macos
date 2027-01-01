/**
 * embed.ts - the ONE place the embedding service is configured.
 *
 * remember() (write) and recall() (read) must embed with the same model, or a query
 * vector and a stored vector live in different spaces and their cosine similarity is
 * noise. Two copies of this configuration would eventually disagree, so both import it
 * from here.
 *
 *   LTM_EMBED_URL    OpenAI-compatible /v1/embeddings endpoint.
 *                    Default: Ollama on this machine, http://127.0.0.1:11434/v1/embeddings
 *   LTM_EMBED_MODEL  Model name sent to that endpoint, and recorded beside every stored
 *                    vector in observations.embedding_model. Default: embeddinggemma
 *
 * The vector column is vector(768), so the model must produce 768 dimensions.
 */

export const DEFAULT_EMBED_URL = 'http://127.0.0.1:11434/v1/embeddings';
export const DEFAULT_EMBED_MODEL = 'embeddinggemma';

// Read at CALL time, not import time: a long-running process sees one value either way,
// and a test can point the SDK at a stub server it started on a random port.
export function embedUrl(): string {
  return process.env.LTM_EMBED_URL || DEFAULT_EMBED_URL;
}
export function embedModel(): string {
  return process.env.LTM_EMBED_MODEL || DEFAULT_EMBED_MODEL;
}
export const EMBED_DIM = 768;
/**
 * How long one embedding call may take, in milliseconds (LTM_EMBED_TIMEOUT_MS, default
 * 20000). Long enough for a COLD load: Ollama unloads an idle model after about five
 * minutes, and on an 8 GB Mac the next call has to read it back from disk first. With
 * the old 3 s limit that reload timed out, so search quietly fell back to keywords and
 * saves waited for the hourly catch-up. A service that is not running at all still
 * fails at once (connection refused), so this wait only applies when something answers.
 */
export const DEFAULT_EMBED_TIMEOUT_MS = 20000;
export function embedTimeoutMs(): number {
  const n = Number(process.env.LTM_EMBED_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : DEFAULT_EMBED_TIMEOUT_MS;
}

/**
 * Embed one text. Returns exactly EMBED_DIM numbers, or null.
 *
 * Null covers every failure (service down, timeout, HTTP error, wrong shape, wrong
 * dimension). Callers report it; nothing here throws. The strict check matters: a vector
 * of the wrong length would be rejected by Postgres at best, and a non-numeric one would
 * be a bad row at worst, so anything that is not exactly 768 finite numbers is null.
 */
export async function embed(text: string): Promise<number[] | null> {
  try {
    const r = await fetch(embedUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: text, model: embedModel() }),
      signal: AbortSignal.timeout(embedTimeoutMs()),
    });
    if (!r.ok) return null;
    // SAFETY: only the optional path data[0].embedding is read, every step optional-chained,
    // and its value stays `unknown` until the checks below prove it is 768 finite numbers.
    const j = (await r.json()) as { data?: Array<{ embedding?: unknown }> };
    const v = j?.data?.[0]?.embedding;
    if (!Array.isArray(v) || v.length !== EMBED_DIM) return null;
    if (!v.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    // SAFETY: the two checks above proved v is an array of exactly EMBED_DIM finite numbers.
    return v as number[];
  } catch {
    return null;
  }
}
