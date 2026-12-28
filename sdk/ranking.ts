/**
 * ranking.ts - the recall() scoring core.
 *
 * The single, named, unit-tested ranking function:
 *   - TRUE half-life via ln2 (exp(-age·ln2/hl)), not the e-folding mislabel.
 *   - type-CONDITIONAL decay (status decays fast, reference/decision slow).
 *   - exact-entity is a bounded additive BOOST, never sim=1.0.
 *   - query unembeddable → neutral 0.5, not 1.0.
 */

import type { MemoryType } from './vocab';
import { halfLifeFor } from './vocab';

export interface RankWeights {
  sim: number;
  recency: number;
  importance: number;
}

/** Default weights. Normalized before use so callers can't skew totals with un-normalized weights. */
export const DEFAULT_WEIGHTS: RankWeights = { sim: 0.6, recency: 0.3, importance: 0.1 };

/** Additive lift for a row that exactly matches the queried entity - a boost, NOT a similarity value. */
export const EXACT_ENTITY_BOOST = 0.12;

export interface Candidate {
  id: number;
  matchType: 'exact' | 'semantic';
  /** Real cosine similarity (0..1) against the query embedding, computed for EVERY candidate. */
  similarity?: number | null;
  importance?: number | null;
  createdAt: Date | string | number;
  type: MemoryType;
}

export interface ScoreOpts {
  now?: number;
  weights?: RankWeights;
  /** Per-call override: a single number (all types) or a partial per-type map. Defaults to vocab HALF_LIFE_DAYS. */
  halfLifeDays?: number | Partial<Record<MemoryType, number>>;
  /** false when the query could not be embedded (embedding service down) → neutral 0.5 similarity for all candidates. */
  queryEmbeddable?: boolean;
}

export interface ScoreComponents {
  sim: number;
  recency: number;
  importance: number;
}

const DAY_MS = 86_400_000;

function normalizeWeights(w: RankWeights): RankWeights {
  const total = w.sim + w.recency + w.importance;
  if (total <= 0) return DEFAULT_WEIGHTS;
  return { sim: w.sim / total, recency: w.recency / total, importance: w.importance / total };
}

function toMs(t: Date | string | number): number {
  // new Date(ms).getTime() returns ms unchanged, so one path covers numbers and ISO strings.
  return t instanceof Date ? t.getTime() : new Date(t).getTime();
}

function resolveHalfLife(type: MemoryType, override?: number | Partial<Record<MemoryType, number>>): number {
  if (typeof override === 'number') return override;
  const perType = override?.[type];
  if (perType != null) return perType;
  return halfLifeFor(type);
}

/** exp(-age·ln2/halfLife): equals exactly 0.5 at age == halfLife (a real half-life, not e-folding). */
export function recencyDecay(ageDays: number, halfLifeDays: number): number {
  return Math.exp(-Math.max(0, ageDays) * Math.LN2 / halfLifeDays);
}

/**
 * Score one candidate. Higher is better. Components are returned for "why did this surface?" debugging
 * (RecallResult.components).
 */
export interface ScoredObservation {
  score: number;
  components: ScoreComponents;
}

export function scoreObservation(c: Candidate, opts: ScoreOpts = {}): ScoredObservation {
  const now = opts.now ?? Date.now();
  const w = normalizeWeights(opts.weights ?? DEFAULT_WEIGHTS);

  const sim = opts.queryEmbeddable === false ? 0.5 : (c.similarity ?? 0);
  const ageDays = (now - toMs(c.createdAt)) / DAY_MS;
  const recency = recencyDecay(ageDays, resolveHalfLife(c.type, opts.halfLifeDays));
  const importance = c.importance ?? 0.5;

  let score = w.sim * sim + w.recency * recency + w.importance * importance;
  if (c.matchType === 'exact') score += EXACT_ENTITY_BOOST;

  return { score, components: { sim, recency, importance } };
}

export interface Ranked<T extends Candidate> {
  candidate: T;
  score: number;
  components: ScoreComponents;
}

/**
 * Score, sort desc, and take `limit`. Dedupes by candidate id (the exact-entity and semantic
 * gathers legitimately overlap).
 *
 * On collision the 'exact' variant WINS. Keeping whichever arrived first silently dropped
 * EXACT_ENTITY_BOOST for rows that were both entity-matched and semantically similar - the
 * common case - because recall.ts gathers semantic before exact. Merging (rather than
 * reordering the gathers) makes the boost independent of gather order, so a future reorder
 * can't quietly reintroduce the bug.
 */
export function rankCandidates<T extends Candidate>(candidates: T[], opts: ScoreOpts = {}, limit?: number): Ranked<T>[] {
  const byId = new Map<number, T>();
  for (const c of candidates) {
    const prev = byId.get(c.id);
    if (!prev) {
      byId.set(c.id, c);
      continue;
    }
    byId.set(c.id, {
      ...prev,
      // 'exact' is a property of the row+query pair, not of which gather returned it first.
      matchType: prev.matchType === 'exact' || c.matchType === 'exact' ? 'exact' : prev.matchType,
      // Keep whichever real cosine we actually computed (the exact gather yields null when
      // the query could not be embedded). Identical when both are present - same row, same vector.
      similarity: prev.similarity ?? c.similarity,
    } as T);
  }

  const ranked: Ranked<T>[] = [];
  for (const c of byId.values()) {
    const { score, components } = scoreObservation(c, opts);
    ranked.push({ candidate: c, score, components });
  }
  ranked.sort((a, b) => b.score - a.score);
  return limit != null ? ranked.slice(0, limit) : ranked;
}
