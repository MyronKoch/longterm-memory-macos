/**
 * forget.ts - hide one memory without deleting it.
 *
 * A memory store must never silently destroy content, and the database role the MCP
 * server uses has no DELETE privilege at all. So "forget" is a flag, not a delete: the
 * row stays in the table (a person can still find it, or bring it back), and recall()
 * stops returning it.
 *
 *   metadata.forgotten         true
 *   metadata.forgotten_at      ISO time
 *   metadata.forgotten_reason  the reason given, or null
 *
 * content_hash is cleared in the same statement. remember() treats identical text for
 * the same entity as "already stored" and returns the existing row; without clearing the
 * hash, a user who forgot a fact and later stated it again would get the hidden row back
 * and the fact would stay invisible.
 */
import type { SqlRunner } from './remember';

/** SQL predicate (alias `o`) that keeps forgotten rows out of a read. Used by recall(). */
export const NOT_FORGOTTEN = `COALESCE(o.metadata->>'forgotten', '') <> 'true'`;

export interface ForgetResult {
  id: number;
  entity: string;
  text: string;
  /** True when the row was already forgotten before this call (nothing changed). */
  alreadyForgotten: boolean;
}

/** Returns the hidden row, or null when no memory has that id. Never deletes. */
export async function forget(run: SqlRunner, input: { id: number; reason?: string }): Promise<ForgetResult | null> {
  if (!Number.isInteger(input.id) || input.id <= 0) return null;

  const [before] = await run(
    `SELECT o.id, o.observation_text, e.name AS entity, (o.metadata->>'forgotten' = 'true') AS forgotten
     FROM observations o JOIN entities e ON e.id = o.entity_id WHERE o.id = $1`,
    [input.id]
  );
  if (!before) return null;
  if (before.forgotten === true) {
    return { id: before.id, entity: before.entity, text: before.observation_text, alreadyForgotten: true };
  }

  // The flag object is passed NATIVE, not stringified: Bun's client stores a stringified
  // value bound to ::jsonb as a jsonb string, and `||` would then not merge it.
  const flags = {
    forgotten: true,
    forgotten_at: new Date().toISOString(),
    forgotten_reason: input.reason?.trim() ? input.reason.trim().slice(0, 500) : null,
  };
  await run(
    `UPDATE observations
     SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb, content_hash = NULL
     WHERE id = $1`,
    [input.id, flags]
  );
  return { id: before.id, entity: before.entity, text: before.observation_text, alreadyForgotten: false };
}
