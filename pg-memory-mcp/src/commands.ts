/**
 * commands.ts - the subcommands of the same binary that serves MCP.
 *
 *   longterm-memory-mcp embed-backlog [--limit N]   embed memories saved without a vector
 *   longterm-memory-mcp selftest                    read-only health checks
 *
 * Both take the database from the DATABASE_URL environment variable only. Each returns
 * its exit code; nothing here calls process.exit, so the functions stay testable.
 */
import { SQL } from "bun";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bunRunner } from "../../sdk/remember";
import { recall } from "../../sdk/recall";
import { embed, embedModel, embedUrl, EMBED_DIM } from "../../sdk/embed";
import { embedBacklog, backlogLine, BACKLOG_DEFAULT_LIMIT } from "../../sdk/backlog";
import { checkDatabaseUrl, sanitizeError, STATE_DIR } from "./config";

/** The schema marker sql/schema.sql records in schema_version. */
const SCHEMA_VERSION = "kit_1";

type Print = (line: string) => void;

function connect(url: string): InstanceType<typeof SQL> {
  // One connection is enough for a one-shot command; fail fast if Postgres is not there.
  return new SQL({ url, max: 1, connectionTimeout: 5 });
}

/** One line that fits a status file: no newlines, bounded. */
function oneLine(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 300);
}

// ── embed-backlog ────────────────────────────────────────────────────────────

/** The same line that was printed, plus when. Telemetry: it must never fail the command. */
function writeEmbedStatus(line: string, stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    writeFileSync(join(stateDir, "embed.status"), `${line}\n# ${ts}\n`);
  } catch {
    // a status file that cannot be written is not a reason to fail the job
  }
}

export function parseLimit(args: string[]): number | { error: string } {
  const i = args.indexOf("--limit");
  const inline = args.find((a) => a.startsWith("--limit="));
  const raw = inline ? inline.slice("--limit=".length) : i >= 0 ? args[i + 1] : undefined;
  if (raw === undefined) {
    return i >= 0 ? { error: "--limit needs a number" } : BACKLOG_DEFAULT_LIMIT;
  }
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return { error: `--limit must be a whole number of 1 or more, got '${raw}'` };
  return Number(raw);
}

/**
 * Exit 0 for OK and for SKIP: a scheduled job must not alarm because the embedding
 * service is simply not running yet. Exit 1 only when the database (or the arguments)
 * are wrong.
 */
export async function embedBacklogCommand(
  args: string[],
  opts: { print?: Print; stateDir?: string } = {},
): Promise<number> {
  const print = opts.print ?? console.log;
  const finish = (line: string, code: number) => {
    print(line);
    writeEmbedStatus(line, opts.stateDir ?? STATE_DIR);
    return code;
  };

  const limit = parseLimit(args);
  if (typeof limit !== "number") return finish(`FAIL ${limit.error}`, 1);
  const db = checkDatabaseUrl(process.env.DATABASE_URL);
  if (!db.ok) return finish(`FAIL ${db.reason}`, 1);

  const sql = connect(db.url);
  try {
    return finish(backlogLine(await embedBacklog(bunRunner(sql), { limit })), 0);
  } catch (error) {
    return finish(`FAIL ${oneLine(sanitizeError(error))}`, 1);
  } finally {
    await sql.close({ timeout: 2 }).catch(() => {});
  }
}

// ── selftest ─────────────────────────────────────────────────────────────────

/**
 * Read-only checks, one line each. Writes NO memory and no read-log row: every database
 * statement runs in one READ ONLY transaction, so Postgres itself refuses a write even if
 * a later change to this function tried one.
 */
export async function selftestCommand(opts: { print?: Print } = {}): Promise<number> {
  const print = opts.print ?? console.log;
  let failures = 0;
  const pass = (what: string) => print(`PASS ${what}`);
  const fail = (what: string, reason: string) => {
    failures++;
    print(`FAIL ${what}: ${oneLine(reason)}`);
  };
  const done = () => {
    print(failures === 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return failures === 0 ? 0 : 1;
  };

  // The embedder is checked first and on its own: it does not need the database.
  const probe = await embed("selftest probe");
  const embedderLine = `embedder returns ${EMBED_DIM} numbers (${embedModel()} at ${embedUrl()})`;
  const reportEmbedder = () => {
    if (probe) pass(embedderLine);
    else fail(embedderLine, `no answer, or the answer was not exactly ${EMBED_DIM} numbers`);
  };

  const db = checkDatabaseUrl(process.env.DATABASE_URL);
  if (!db.ok) {
    fail("database reachable", db.reason);
    reportEmbedder();
    return done();
  }

  const sql = connect(db.url);
  let conn: Awaited<ReturnType<typeof sql.reserve>> | undefined;
  try {
    try {
      conn = await sql.reserve();
      await conn.unsafe("BEGIN TRANSACTION READ ONLY");
      const [who] = await conn.unsafe("SELECT current_user AS u");
      pass(`database reachable (${db.target}, current_user=${who.u})`);
    } catch (error) {
      fail("database reachable", `${db.target}: ${sanitizeError(error)}`);
      conn = undefined;
    }

    if (conn) {
      // A failed statement aborts the transaction, so each check sits behind a savepoint:
      // one FAIL must not turn every later check into "transaction is aborted".
      const check = async (what: string, fn: (c: NonNullable<typeof conn>) => Promise<string | null>) => {
        try {
          await conn!.unsafe("SAVEPOINT selftest");
          const problem = await fn(conn!);
          await conn!.unsafe("RELEASE SAVEPOINT selftest");
          if (problem) fail(what, problem);
          else pass(what);
        } catch (error) {
          await conn!.unsafe("ROLLBACK TO SAVEPOINT selftest").catch(() => {});
          fail(what, sanitizeError(error));
        }
      };

      await check(`schema present (schema_version has ${SCHEMA_VERSION})`, async (c) => {
        const rows = await c.unsafe("SELECT 1 FROM schema_version WHERE version = $1", [SCHEMA_VERSION]);
        return rows.length > 0 ? null : `schema_version has no '${SCHEMA_VERSION}' row; apply sql/schema.sql`;
      });

      await check("role cannot DELETE memories", async (c) => {
        const [row] = await c.unsafe(
          "SELECT current_user AS u, has_table_privilege(current_user, 'public.observations', 'DELETE') AS can_delete",
        );
        return row.can_delete === false
          ? null
          : `'${row.u}' holds DELETE on observations; connect as the restricted role from sql/06_create_mcp_role.sql`;
      });

      reportEmbedder();

      // Runs even without an embedding (recall then matches nothing): the point is that
      // the search statement itself executes against this schema. Zero results is fine.
      await check("search works", async (c) => {
        const results = await recall(c, { query: "selftest probe", queryEmbedding: probe, limit: 3, logReads: false });
        return Array.isArray(results) ? null : "recall did not return a list";
      });

      await conn.unsafe("ROLLBACK").catch(() => {});
    } else {
      reportEmbedder();
    }
  } finally {
    conn?.release();
    await sql.close({ timeout: 2 }).catch(() => {});
  }
  return done();
}

export const USAGE = `longterm-memory-mcp - long-term memory for Claude

  longterm-memory-mcp                            run the MCP server on stdio
  longterm-memory-mcp embed-backlog [--limit N]  embed memories that have no embedding yet (default 200)
  longterm-memory-mcp selftest                   read-only checks of the database and the embedding service
  longterm-memory-mcp --version

Environment:
  DATABASE_URL     postgresql://user@host:port/database (required)
  LTM_EMBED_URL    embeddings endpoint (default: Ollama, http://127.0.0.1:11434/v1/embeddings)
  LTM_EMBED_MODEL  embedding model name (default: embeddinggemma)`;
