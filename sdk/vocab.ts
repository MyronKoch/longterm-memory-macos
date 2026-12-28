/**
 * vocab.ts - controlled vocabulary for the memory SDK.
 *
 * The canonical values MIRROR the vocab_source and vocab_type tables in sql/schema.sql;
 * keep them in step. This side owns write-time validation (remember()) and read-time
 * decay (recall()). Adding a canonical value is a change in BOTH places.
 */

// ── Canonical enums ──────────────────────────────────────────
export const SOURCES = ['capture', 'agent', 'curated', 'import'] as const;
export type MemorySource = (typeof SOURCES)[number];

export const TYPES = ['decision', 'bugfix', 'insight', 'milestone', 'status', 'reference', 'warning', 'context'] as const;
export type MemoryType = (typeof TYPES)[number];

// Per-type recency half-life in days - feeds scoreObservation().
// status decays fast (a 3-week-old TODO is likely done);
// reference/decision/warning persist (a 6-month-old decision is still true).
export const HALF_LIFE_DAYS = {
  decision: 180,
  bugfix: 60,
  insight: 60,
  milestone: 30,
  status: 21,
  reference: 365,
  warning: 180,
  // A durable fact ABOUT an entity ("Dana is the user's sister"), so it decays like
  // reference, not like status: it is not a three-week-old TODO.
  context: 365,
} satisfies Record<MemoryType, number>;

// ── Synonym → canonical maps ──
// A caller (usually a model) that sends a near-miss gets it normalized instead of rejected.
/** Looked up with arbitrary stored strings, so the key type stays open. */
export interface LegacySourceTable { readonly [legacy: string]: MemorySource }
export interface LegacyTypeTable { readonly [legacy: string]: MemoryType }

export const SOURCE_MAP: LegacySourceTable = {
  'capture-hook': 'capture', session: 'capture', conversation: 'capture', session_summary: 'capture',
  manual: 'curated', user: 'curated',
  imported: 'import', chunked: 'import',
  claude: 'agent', assistant: 'agent', 'claude-code': 'agent', claude_code: 'agent',
};

export const TYPE_MAP: LegacyTypeTable = {
  '': 'insight',
  // decision
  architecture_decision: 'decision', architecture: 'decision', decision: 'decision',
  'architecture-decision': 'decision', architectural_decision: 'decision', strategic_decision: 'decision',
  strategy: 'decision', design: 'decision', policy: 'decision', rule: 'decision', naming: 'decision',
  methodology: 'decision', planning: 'decision', 'strategic-analysis': 'decision',
  direction: 'decision',
  // bugfix
  bugfix: 'bugfix', bug_fix: 'bugfix', 'bug-fix': 'bugfix', bug: 'bugfix', problem: 'bugfix',
  debugging: 'bugfix', incident: 'bugfix', incident_fix: 'bugfix', issue: 'bugfix', fix: 'bugfix',
  bug_report: 'bugfix', 'bug-report': 'bugfix', bug_pattern: 'bugfix', solution: 'bugfix',
  // milestone
  milestone: 'milestone', technical_achievement: 'milestone', project_update: 'milestone',
  feature: 'milestone', achievement: 'milestone', implementation: 'milestone', upgrade: 'milestone',
  enhancement: 'milestone', creative_output: 'milestone', release: 'milestone', changelog: 'milestone',
  'component-addition': 'milestone', event: 'milestone', migration: 'milestone',
  // status
  session_outcome: 'status', session_context: 'status', status: 'status', pending_work: 'status',
  project_status: 'status', 'project-status': 'status', 'pending-action': 'status', pending_action: 'status',
  pending: 'status', todo: 'status', project: 'status', project_context: 'status', session: 'status',
  // 'context' is canonical and is NOT absorbed into status.
  cross_agent_coordination: 'status', coordination: 'status', collaboration: 'status',
  process: 'status', configuration: 'status', infrastructure: 'status', sync: 'status', operational: 'status',
  maintenance: 'status', 'system-maintenance': 'status', devops: 'status', role_assignment: 'status',
  verification: 'status', testing: 'status', test: 'status', update: 'status', 'future-work': 'status',
  retirement: 'status',
  // reference
  reference: 'reference', technical_documentation: 'reference', contact: 'reference',
  // warning
  critical_warning: 'warning', warning: 'warning', security: 'warning', gotcha: 'warning',
  known_issue: 'warning', blocker: 'warning', 'hard-constraint': 'warning', 'config-discovery': 'warning',
  // insight (default bucket)
  note: 'insight', fact: 'insight', insight: 'insight', technical: 'insight', observation: 'insight',
  lesson: 'insight', pattern: 'insight', research: 'insight', preference: 'insight', user_preference: 'insight',
  durable_fact: 'insight', background: 'insight', business: 'insight', analysis: 'insight', learning: 'insight',
  discovery: 'insight', behavior: 'insight', lesson_learned: 'insight', 'lesson-learned': 'insight',
  'competitive-intel': 'insight', technical_knowledge: 'insight', code_review: 'insight', tool: 'insight',
  philosophical_discussion: 'insight', trick: 'insight', feedback: 'insight', project_revelation: 'insight',
  clarification: 'insight', episode: 'insight', user_goal: 'insight', capability: 'insight', skill: 'insight',
  audit: 'insight', business_context: 'insight',
  'advisory-pattern': 'insight', domain_knowledge: 'insight',
};

// ── Validation (remember()) ──────────────────────────────────
const SOURCE_SET = new Set<string>(SOURCES);
const TYPE_SET = new Set<string>(TYPES);
const isSource = (v: string): v is MemorySource => SOURCE_SET.has(v);
const isType = (v: string): v is MemoryType => TYPE_SET.has(v);

/** Canonical if already canonical, else normalize via the legacy map, else null (caller rejects - fail loud). */
export function normalizeSource(raw: string | null | undefined): MemorySource | null {
  if (raw == null) return null;
  const v = raw.trim();
  if (isSource(v)) return v;
  return SOURCE_MAP[v] ?? null;
}

export function normalizeType(raw: string | null | undefined): MemoryType | null {
  const v = (raw ?? '').trim();
  if (isType(v)) return v;
  return TYPE_MAP[v] ?? null; // '' maps to 'insight'
}

/** Half-life (days) for a type; used by scoreObservation(). Defaults to 45 if an unknown type slips through. */
export function halfLifeFor(type: MemoryType): number {
  return HALF_LIFE_DAYS[type] ?? 45;
}
