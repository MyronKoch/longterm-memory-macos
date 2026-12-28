/**
 * config.ts - what the server and the command-line subcommands both need to agree on:
 * where the state files live, and how a database connection string is checked.
 */
import { join } from "node:path";
import { homedir } from "node:os";

/** Status files. Never contain credentials: only host:port/database. */
export const STATE_DIR = join(homedir(), "Library", "Application Support", "longterm-memory");

export type DatabaseConfig =
  | { ok: true; url: string; target: string }
  | { ok: false; reason: string };

/**
 * Check a connection string BEFORE anything tries to connect with it.
 * The reason never echoes the value: an unparseable string can still carry credentials.
 */
export function checkDatabaseUrl(raw: string | undefined): DatabaseConfig {
  if (!raw) return { ok: false, reason: "no connection string (DATABASE_URL is not set)" };

  // A launcher that fills the value from a template passes the LITERAL text "${SOMETHING}"
  // when the variable behind it is unset. That is a non-empty string, so an "is it set?"
  // check passes, and the mistake only shows up later as a baffling "host not found".
  if (raw.includes("${")) {
    return { ok: false, reason: "connection string contains a literal '${' - a template variable was never filled in" };
  }

  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: "connection string is not a parseable URL" };
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) {
    return { ok: false, reason: `unsupported scheme '${u.protocol}//' - expected postgresql://` };
  }
  if (!u.hostname) return { ok: false, reason: "connection string has no host" };
  return { ok: true, url: raw, target: `${u.hostname}:${u.port || "5432"}${u.pathname || ""}` };
}

export function sanitizeError(error: unknown): string {
  return String(error).replace(/password=[^\s&]+/gi, "password=***").replace(/:[^@]+@/g, ":***@");
}
