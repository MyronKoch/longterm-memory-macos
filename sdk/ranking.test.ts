/**
 * ranking.test.ts - locks in the ranking properties.
 * Run: bun test sdk/ranking.test.ts
 */
import { describe, it, expect } from 'bun:test';
import { scoreObservation, rankCandidates, recencyDecay, EXACT_ENTITY_BOOST, type Candidate } from './ranking';

const NOW = 1_700_000_000_000; // fixed clock so tests are deterministic
const daysAgo = (d: number) => NOW - d * 86_400_000;

describe('recencyDecay - TRUE half-life', () => {
  it('is exactly 0.5 at age == half-life (not 0.368)', () => {
    expect(recencyDecay(45, 45)).toBeCloseTo(0.5, 6);
    expect(recencyDecay(180, 180)).toBeCloseTo(0.5, 6);
  });
  it('is 1.0 at age 0 and halves each half-life', () => {
    expect(recencyDecay(0, 45)).toBeCloseTo(1.0, 6);
    expect(recencyDecay(90, 45)).toBeCloseTo(0.25, 6);
  });
});

describe('type-conditional decay', () => {
  it('reference outranks status when everything else is equal (slow vs fast decay)', () => {
    const base = { id: 1, matchType: 'semantic' as const, similarity: 0.5, importance: 0.7, createdAt: daysAgo(60) };
    const ref = scoreObservation({ ...base, type: 'reference' }, { now: NOW });
    const stat = scoreObservation({ ...base, id: 2, type: 'status' }, { now: NOW });
    expect(ref.score).toBeGreaterThan(stat.score);
    expect(ref.components.recency).toBeGreaterThan(0.85); // hl 365
    expect(stat.components.recency).toBeLessThan(0.2);     // hl 21
  });
});

describe('the stale-focus bug does NOT return (importance is a nudge, not the sort key)', () => {
  it('a recent normal-importance row beats an OLD max-importance row', () => {
    // The original bug: importance=1 age-200 outranked recent importance=0.7 work.
    const oldHi: Candidate = { id: 1, matchType: 'exact', similarity: 0.5, importance: 1.0, createdAt: daysAgo(200), type: 'status' };
    const recentLo: Candidate = { id: 2, matchType: 'exact', similarity: 0.5, importance: 0.7, createdAt: daysAgo(1), type: 'status' };
    const [top] = rankCandidates([oldHi, recentLo], { now: NOW });
    expect(top.candidate.id).toBe(2); // recent wins
  });
});

describe('exact-entity is a bounded boost, NOT sim=1.0', () => {
  it('exact adds exactly EXACT_ENTITY_BOOST over an identical semantic row', () => {
    const common = { id: 1, similarity: 0.4, importance: 0.7, createdAt: daysAgo(10), type: 'insight' as const };
    const exact = scoreObservation({ ...common, matchType: 'exact' }, { now: NOW });
    const semantic = scoreObservation({ ...common, id: 2, matchType: 'semantic' }, { now: NOW });
    expect(exact.score - semantic.score).toBeCloseTo(EXACT_ENTITY_BOOST, 6);
  });
  it('a high-similarity semantic row can still beat a low-similarity exact row (query is not decorative)', () => {
    const exactWeak: Candidate = { id: 1, matchType: 'exact', similarity: 0.05, importance: 0.7, createdAt: daysAgo(5), type: 'status' };
    const semanticStrong: Candidate = { id: 2, matchType: 'semantic', similarity: 0.95, importance: 0.7, createdAt: daysAgo(5), type: 'status' };
    const [top] = rankCandidates([exactWeak, semanticStrong], { now: NOW });
    expect(top.candidate.id).toBe(2);
  });
});

describe('old warning still surfaces when the query matches it', () => {
  it('a 240-day warning the query matches beats fresh status noise it does not', () => {
    const oldWarning: Candidate = { id: 1, matchType: 'semantic', similarity: 0.9, importance: 1.0, createdAt: daysAgo(240), type: 'warning' };
    const freshStatus: Candidate = { id: 2, matchType: 'semantic', similarity: 0.3, importance: 0.7, createdAt: daysAgo(1), type: 'status' };
    const [top] = rankCandidates([oldWarning, freshStatus], { now: NOW });
    expect(top.candidate.id).toBe(1);
  });
});

describe('query unembeddable → neutral 0.5 similarity', () => {
  it('uses 0.5 for sim regardless of stored similarity', () => {
    const c: Candidate = { id: 1, matchType: 'semantic', similarity: 0.9, importance: 0.7, createdAt: daysAgo(10), type: 'insight' };
    const s = scoreObservation(c, { now: NOW, queryEmbeddable: false });
    expect(s.components.sim).toBe(0.5);
  });
});

describe('weights are normalized', () => {
  it('un-normalized weights do not inflate the score beyond ~1 + boost', () => {
    const c: Candidate = { id: 1, matchType: 'semantic', similarity: 1, importance: 1, createdAt: daysAgo(0), type: 'reference' };
    const s = scoreObservation(c, { now: NOW, weights: { sim: 50, recency: 50, importance: 50 } });
    expect(s.score).toBeLessThanOrEqual(1.0001);
  });
});

describe('rankCandidates dedupes by id', () => {
  it('collapses overlapping exact+semantic gathers', () => {
    const dup: Candidate = { id: 7, matchType: 'exact', similarity: 0.5, importance: 0.7, createdAt: daysAgo(3), type: 'insight' };
    const out = rankCandidates([dup, { ...dup, matchType: 'semantic' }], { now: NOW });
    expect(out.length).toBe(1);
  });

  // Regression: recall.ts gathers SEMANTIC before EXACT. Keeping the first-seen variant made the
  // duplicate 'exact' row lose EXACT_ENTITY_BOOST - precisely for rows that were both
  // entity-matched and similar. The merge must be order-independent.
  it('an exact row that also appears in the semantic gather KEEPS its boost (either order)', () => {
    const base = { id: 7, similarity: 0.5, importance: 0.7, createdAt: daysAgo(3), type: 'insight' as const };
    const semanticFirst = rankCandidates(
      [{ ...base, matchType: 'semantic' }, { ...base, matchType: 'exact' }], { now: NOW });
    const exactFirst = rankCandidates(
      [{ ...base, matchType: 'exact' }, { ...base, matchType: 'semantic' }], { now: NOW });
    const semanticOnly = rankCandidates([{ ...base, id: 8, matchType: 'semantic' }], { now: NOW });

    expect(semanticFirst[0].candidate.matchType).toBe('exact');
    expect(semanticFirst[0].score).toBeCloseTo(exactFirst[0].score, 9);        // order-independent
    expect(semanticFirst[0].score - semanticOnly[0].score).toBeCloseTo(EXACT_ENTITY_BOOST, 9);
  });

  it('keeps the real cosine when the exact gather could not compute one (null similarity)', () => {
    const base = { id: 9, importance: 0.7, createdAt: daysAgo(3), type: 'insight' as const };
    const out = rankCandidates(
      [{ ...base, matchType: 'semantic', similarity: 0.8 }, { ...base, matchType: 'exact', similarity: null }],
      { now: NOW });
    expect(out.length).toBe(1);
    expect(out[0].candidate.matchType).toBe('exact');
    expect(out[0].components.sim).toBe(0.8); // cosine preserved, not clobbered by the null
  });
});
