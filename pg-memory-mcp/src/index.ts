#!/usr/bin/env bun

/**
 * longterm-memory MCP server.
 *
 * Runs under BUN (it ships as one compiled binary inside a Claude Desktop Extension) and
 * talks to PostgreSQL through Bun's built-in SQL client. Five tools:
 *
 *   remember       save one memory (the only way a new memory is written)
 *   search_memory  find memories by meaning
 *   forget         hide one memory (flagged, never deleted)
 *   query          read-only SELECT
 *   mutate         guarded INSERT / UPDATE / DELETE for corrections
 *
 * With an argument it is a command-line tool instead (see commands.ts):
 *
 *   embed-backlog [--limit N]   embed memories saved while the embedding service was down
 *   selftest                    read-only health checks
 *   --version
 *
 * There is deliberately NO general "run any SQL" tool. The security boundary is the
 * database role this server connects as (see sql/06_create_mcp_role.sql); the guards in
 * guards.ts only reduce the blast radius on top of it.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SQL } from "bun";
import { z } from "zod";
import { remember, bunRunner, toPgArrayLiteral, RememberError, MAX_TEXT_LENGTH } from "../../sdk/remember";
import { SOURCES, TYPES } from "../../sdk/vocab";
import { recordReads } from "../../sdk/reads";
import { recall } from "../../sdk/recall";
import { forget } from "../../sdk/forget";
import { embed, embedModel, embedUrl } from "../../sdk/embed";
import {
  hasMultipleStatements,
  normalizeSql,
  isRowWritingStatement,
  isUnqualifiedWrite,
  isObservationInsert,
  isExcludedCwd,
  stampWriter,
} from "./guards";
import { checkDatabaseUrl, sanitizeError, STATE_DIR } from "./config";
import { embedBacklogCommand, selftestCommand, USAGE } from "./commands";
// Inlined by the bundler at build time, so the binary's version is package.json's version.
import pkg from "../package.json" with { type: "json" };
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";

const SERVER_NAME = "longterm-memory";
const SERVER_VERSION: string = pkg.version;

// ── Subcommands ──────────────────────────────────────────────────────────────
// Handled before anything below runs: a subcommand must not start the MCP server, and
// must not write the server's status file. With no argument this falls straight through.
const command = process.argv[2];
if (command === "--version" || command === "-v") {
  console.log(SERVER_VERSION);
  process.exit(0);
}
if (command === "--help" || command === "-h" || command === "help") {
  console.log(USAGE);
  process.exit(0);
}
if (command === "embed-backlog") {
  process.exit(await embedBacklogCommand(process.argv.slice(3)));
}
if (command === "selftest") {
  process.exit(await selftestCommand());
}

// ── Self-reported health ─────────────────────────────────────────────────────
// One line, `STATE ISO-TS DETAIL` (whole seconds), written from INSIDE this process.
// A bad connection string is a property of THIS process's environment, so no outside
// check can see it: the process that holds the dependency says whether it works.
// Never contains credentials: only host:port/database.
const STATUS_PATH = join(STATE_DIR, "mcp.status");

/**
 * EVERY FAIL, KEPT. The status file is one slot, last writer wins, so a failing launch
 * is erased by the next healthy one and the reason is gone by the time anyone looks.
 * This log is append-only and bounded, and sits beside the status file.
 */
const FAIL_LOG_PATH = join(STATE_DIR, "mcp.fail.log");
const FAIL_LOG_KEEP = 50;
/** Trim only past double the cap, so the rewrite happens once per ~50 failures. */
const FAIL_LOG_TRIM_AT = FAIL_LOG_KEEP * 2;

/** How long a successful connection stays authoritative about the DATABASE. */
const OK_AUTHORITATIVE_MS = 15 * 60 * 1000;

function nowStamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function readExistingOk(): { line: string; ageMs: number } | null {
  try {
    const first = readFileSync(STATUS_PATH, "utf8").split("\n")[0] ?? "";
    const m = /^OK (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) /.exec(first);
    if (!m) return null;
    return { line: first, ageMs: Date.now() - Date.parse(m[1]!) };
  } catch {
    return null;
  }
}

/**
 * `config:` and `connect:` answer DIFFERENT questions.
 *   config:  THIS launch was configured wrong. Says nothing about the database.
 *   connect: the DATABASE is unreachable.
 * Several copies of this server can run at once (one per app that uses it), all writing
 * this one file. So a config failure does not overwrite a database that connected moments
 * ago: it is recorded on a `#` line under the OK instead. A connect failure always wins.
 */
function writeStatus(state: "OK" | "FAIL", detail: string) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const ts = nowStamp();
    if (state === "FAIL") appendFailLog(ts, detail);

    if (state === "FAIL" && detail.startsWith("config:")) {
      const ok = readExistingOk();
      if (ok && ok.ageMs >= 0 && ok.ageMs < OK_AUTHORITATIVE_MS) {
        writeFileSync(
          STATUS_PATH,
          `${ok.line}\n` +
            `# ${ts} another launch FAILED ${detail} (ppid=${process.ppid})\n` +
            `# the database connected ${Math.round(ok.ageMs / 1000)}s ago, so this is a\n` +
            `# misconfigured launch, not an outage.\n`,
        );
        return;
      }
    }
    writeFileSync(STATUS_PATH, `${state} ${ts} ${detail}\n`);
  } catch {
    // status is telemetry; it must never take the server down
  }
}

function appendFailLog(ts: string, detail: string): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(FAIL_LOG_PATH, `${ts} ${detail} | pid=${process.pid} ppid=${process.ppid}\n`);
    const lines = readFileSync(FAIL_LOG_PATH, "utf8").split("\n").filter(Boolean);
    if (lines.length > FAIL_LOG_TRIM_AT) {
      const tmp = `${FAIL_LOG_PATH}.${process.pid}.tmp`;
      writeFileSync(tmp, lines.slice(-FAIL_LOG_KEEP).join("\n") + "\n");
      renameSync(tmp, FAIL_LOG_PATH); // atomic: a reader never sees a torn file
    }
  } catch {
    // Same contract as the status file: telemetry must never take the server down.
  }
}

function fatalConfig(reason: string): never {
  writeStatus("FAIL", `config: ${reason}`);
  console.error(`${SERVER_NAME}: ${reason}`);
  console.error("Set the DATABASE_URL environment variable (postgresql://user@host:port/database).");
  process.exit(1);
}

// ── Connection string ────────────────────────────────────────────────────────
const connectionString = process.env.DATABASE_URL || process.argv[2];
// A process's ARGUMENTS are readable by every other process of the same user (`ps`);
// its environment is not. A connection string can carry a password, so argv stays
// supported but is never silent: the status line and stderr both name the exposure.
const configSource = process.env.DATABASE_URL ? "env" : "argv";
const credentialOnArgv = configSource === "argv" && /:[^:@/]+@/.test(process.argv[2] ?? "");

// Never echo the value on failure: an unparseable string can still carry credentials.
const database = checkDatabaseUrl(connectionString);
if (!database.ok) fatalConfig(database.reason);
const dbTarget = database.target;

// Startup probe schedule: immediately, then after 5s and 15s (each attempt also has the
// 5s connect timeout), so FAIL means Postgres stayed unreachable for about 35s.
const STARTUP_PROBE_DELAYS_MS = [0, 5000, 15000];
const RECOVERY_PROBE_MS = 60000;
const STATEMENT_TIMEOUT_MS = 30000;

// Bun's client connects lazily and replaces a connection that drops (a Postgres restart,
// a laptop waking from sleep) on the next query, so there is no pool error to handle.
const sql = new SQL({ url: database.url, max: 5, connectionTimeout: 5 });

const machine = process.env.LTM_MACHINE || hostname().split(".")[0]!.toLowerCase();

/** Tool-call params: Bun's client does not marshal a JS array into a Postgres array. */
function marshalParams(params: unknown[] | undefined): any[] {
  return (params ?? []).map((p) => (Array.isArray(p) ? toPgArrayLiteral(p) : p));
}

interface SqlOutcome {
  rowCount: number;
  rows: unknown[];
}

/**
 * Run ONE statement in its own transaction on a dedicated connection.
 *
 * A reserved connection (not the pool) because BEGIN ... COMMIT must all travel on the
 * same connection. Read-only mode is enforced by Postgres, not by reading the SQL: a
 * `SELECT` that calls a writing function still cannot write. The statement timeout is
 * SET LOCAL, so it ends with the transaction and never leaks onto a pooled connection.
 */
async function runInTransaction(readOnly: boolean, text: string, params: unknown[] | undefined): Promise<SqlOutcome> {
  const conn = await sql.reserve();
  try {
    await conn.unsafe(readOnly ? "BEGIN TRANSACTION READ ONLY" : "BEGIN");
    try {
      await conn.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      const result = await conn.unsafe(text, marshalParams(params));
      await conn.unsafe("COMMIT");
      const rows = Array.isArray(result) ? [...result] : [];
      return { rowCount: Number(result?.count ?? rows.length), rows };
    } catch (error) {
      await conn.unsafe("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    conn.release();
  }
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function reply(payload: unknown, isError = false): ToolResult {
  // bigint (COUNT(*), bigserial) is not JSON; send it as a string rather than throw.
  const text = JSON.stringify(payload, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

/**
 * Log which memories the `query` tool actually SERVED.
 *
 * 1. THIS CANNOT RUN INSIDE THE QUERY'S TRANSACTION. That transaction is READ ONLY, so
 *    an INSERT there fails - and recordReads fails open, so it would swallow the error
 *    and log nothing on every call, forever, while the tool kept working. It runs on the
 *    pool, after the read transaction has committed.
 *
 * 2. `query` IS ARBITRARY SQL, NOT A SEARCH. There is no fixed result shape, so "were
 *    these memories?" is a judgement: the statement must name observations AND the rows
 *    must carry a numeric id. A `SELECT COUNT(*)` therefore excludes itself, which is
 *    right, because a count served no memories to anybody.
 *
 * Never awaited by the result path and never branched on.
 */
function logServedRows(text: string, normalized: string, rows: unknown[]): void {
  try {
    if (!/\bobservations\b|\ball_observations\b/.test(normalized)) return;
    const ids = (rows as Array<{ id?: unknown }>)
      .map((r) => Number(r?.id))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length === 0) return;
    void recordReads(bunRunner(sql), { ids, reader: "mcp-search", query: text, machine });
  } catch {
    // Same contract as recordReads: a read must never fail because its log did.
  }
}

const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

const paramsSchema = z.array(z.unknown()).optional().describe("Values for the $1, $2, ... placeholders in the SQL, in order.");

// ── remember ─────────────────────────────────────────────────────────────────
server.tool(
  "remember",
  `Save ONE thing to the user's long-term memory so it is still known in future conversations.

WHEN TO SAVE: the user states a lasting fact about themselves, their life, their work or the people and things around them; states a preference ("I prefer...", "I never..."); makes a decision; or asks you to remember something. Do not save small talk, things that only matter for this conversation, or anything the user asked you not to keep.

ONE FACT PER MEMORY. Keep each memory to a single fact in one or two plain sentences, written so it makes sense on its own months from now (say who or what it is about; write "Dana, the user's sister, lives in Lisbon", not "she lives there"). If the user tells you three things, call this three times. Text must be under ${MAX_TEXT_LENGTH} characters; longer text is refused, not split.

entity is REQUIRED: the person, project, place or topic the memory is filed under, such as "Dana", "kitchen renovation" or "the user". Use the same name each time for the same thing; names match regardless of capital letters, and a new one is created automatically.

type is one of: ${TYPES.join(", ")}. Use "context" for a lasting fact about a person or thing, "insight" for a preference or something learned, "decision" for a choice that was made, "reference" for where something can be found, "warning" for something to avoid, "status" for where things stand right now.

Saving the same text for the same entity twice does no harm: the existing memory is returned. Tell the user briefly what you saved.`,
  {
    entity: z.string().describe('REQUIRED. Who or what this memory is about: a person, project, place or topic (for example "Dana", "kitchen renovation", "the user"). Created if new.'),
    text: z.string().describe(`The memory itself: ONE fact, in plain words, under ${MAX_TEXT_LENGTH} characters, understandable on its own.`),
    type: z.string().describe(`What kind of memory: ${TYPES.join(" | ")}`),
    importance: z.number().min(0).max(1).optional().describe("0 to 1, default 0.7. Use 0.9 or more only for things the user said are very important."),
    tags: z.array(z.string()).optional().describe("Optional short labels to group memories, such as [\"family\"] or [\"health\"]."),
    entityType: z.string().optional().describe("Only used when the entity is new: 'person', 'project', 'place', 'organization' or 'concept'."),
    source: z.string().optional().describe(`Leave this out in normal use. Where the memory came from: ${SOURCES.join(" | ")}. Default 'agent'.`),
    metadata: z.record(z.string(), z.unknown()).optional().describe("Optional extra details as JSON. Leave this out in normal use."),
  },
  async (input): Promise<ToolResult> => {
    // Some folders are off limits for memory (LTM_EXCLUDED_FOLDERS).
    if (isExcludedCwd(process.cwd())) {
      return reply({ ok: false, error: "Saving memories is turned off in this folder (it is on the excluded list). Nothing was saved." }, true);
    }
    try {
      // remember() re-validates type, source, text length and entity and throws on anything invalid.
      const result = await remember(bunRunner(sql), { ...input, metadata: stampWriter(input.metadata, process.cwd()) });
      return reply({
        ok: true,
        ...result,
        note: result.deduped
          ? "This exact memory was already saved; nothing was duplicated."
          : result.embeddingState === "inline"
            ? "Saved. It can be found by meaning with search_memory right away."
            : result.embeddingState === "failed"
              ? "Saved, but the embedding service did not answer, so search_memory cannot find it by meaning yet. It will become searchable after the embeddings backfill runs. The memory itself is safe."
              : "Saved. It becomes searchable by meaning after the embeddings backfill runs.",
      });
    } catch (error) {
      // A rejected write is a CALLER mistake (missing entity, unknown type, text too long).
      // Say so plainly with the fix, never a silent success.
      const isContract = error instanceof RememberError;
      return reply({
        ok: false,
        error: isContract ? error.message : sanitizeError(error),
        hint: isContract ? "Nothing was saved. Fix the call and try again." : undefined,
      }, true);
    }
  },
);

// ── search_memory ────────────────────────────────────────────────────────────
const SEARCH_DEFAULT_LIMIT = 7;
const SEARCH_MAX_LIMIT = 25;

server.tool(
  "search_memory",
  `Search the user's long-term memory by meaning. Returns the saved memories most related to what you ask, best match first.

CALL THIS AT THE START OF A CONVERSATION, before your first real answer, with a short description of what the user is asking about, so you begin with what is already known about them. Call it again WHENEVER the user refers to something from before ("like I told you", "my usual", "the project", a name you do not recognise), and before you say you do not know something about the user.

query is plain words describing what you are looking for; it does not need to match the saved wording ("where the user's sister lives" finds "Dana moved to Lisbon"). Give entity as well when you want everything filed under one person, project or topic.

Each result has: id, entity, text, type, importance, created_at (the user's local time) and similarity (0 to 1; higher means closer in meaning, and below about 0.3 is usually unrelated). An empty list means nothing relevant is saved: say so rather than guess. Memories the user asked to forget are never returned.`,
  {
    query: z.string().describe("What to look for, in plain words."),
    entity: z.string().optional().describe("Optional. Also include memories filed under this exact person, project or topic name."),
    limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional().describe(`How many results to return. Default ${SEARCH_DEFAULT_LIMIT}, at most ${SEARCH_MAX_LIMIT}.`),
  },
  async ({ query, entity, limit }): Promise<ToolResult> => {
    const text = (query ?? "").trim();
    if (!text) return reply({ error: "query is required: describe what you are looking for." }, true);
    const n = Math.min(Math.max(Math.trunc(limit ?? SEARCH_DEFAULT_LIMIT), 1), SEARCH_MAX_LIMIT);
    try {
      // Embedded here, once, and handed to recall(): that way this tool KNOWS whether the
      // search ran by meaning, and can say so instead of returning a confident empty list.
      const queryEmbedding = await embed(text);
      const results = await recall(sql, {
        query: text,
        entity: entity?.trim() || undefined,
        limit: n,
        queryEmbedding,
        logReads: false, // logged below, under this tool's own reader name
      });
      void recordReads(bunRunner(sql), { ids: results.map((r) => r.id), reader: "mcp-search", query: text, machine });
      return reply({
        count: results.length,
        results: results.map((r) => ({
          id: r.id,
          entity: r.entityName,
          text: r.text,
          type: r.type,
          importance: r.importance,
          created_at: formatLocalTimestamp(r.createdAt),
          // Without a query embedding there is no real similarity to report.
          similarity: queryEmbedding ? Math.round(r.components.sim * 10000) / 10000 : null,
        })),
        ...(queryEmbedding
          ? {}
          : {
              warning:
                "The embedding service did not answer, so this search could NOT match by meaning. " +
                (entity
                  ? "Only memories filed under the given entity are listed."
                  : "No results does not mean nothing is saved.") +
                " For a keyword search, use the query tool with ILIKE on observation_text. Tell the user that memory search is not fully working right now.",
            }),
      });
    } catch (error) {
      return reply({ error: sanitizeError(error) }, true);
    }
  },
);

/**
 * created_at is `timestamp without time zone`, holding the user's local wall-clock time.
 * Bun's client hands it back as a Date built as if that wall-clock time were UTC, so the
 * UTC fields of the Date ARE the local time. Print those, without a zone suffix, rather
 * than an ISO string whose "Z" would claim a time that is hours off.
 */
function formatLocalTimestamp(value: unknown): string {
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

// ── forget ───────────────────────────────────────────────────────────────────
server.tool(
  "forget",
  `Hide ONE memory so it no longer comes up in search_memory. Use this when the user asks you to forget something, or says a saved memory is wrong or out of date.

HOW TO USE IT: first call search_memory to find the memory. Then show the user the text you found and confirm that this is the one they mean. Only then call forget with that memory's id. Never guess an id, and never forget several memories on one vague request: confirm each one.

Nothing is deleted. The memory is marked as forgotten and stays in the database, so it can be brought back by a person later; this server cannot delete memories at all. The reply contains the text that was hidden, so you can tell the user exactly what was forgotten. If the fact changed rather than stopped being true, forget the old memory and save the new one with remember.`,
  {
    id: z.number().int().positive().describe("The id of the memory to hide, taken from a search_memory result."),
    reason: z.string().optional().describe('Optional. Why it is being forgotten, in a few words (for example "user moved house").'),
  },
  async ({ id, reason }): Promise<ToolResult> => {
    try {
      const result = await forget(bunRunner(sql), { id, reason });
      if (!result) {
        return reply({ ok: false, error: `There is no memory with id ${id}. Use search_memory to find the right id. Nothing was changed.` }, true);
      }
      return reply({
        ok: true,
        id: result.id,
        entity: result.entity,
        text: result.text,
        forgotten: true,
        note: result.alreadyForgotten
          ? "This memory was already forgotten; nothing changed."
          : "This memory is now hidden from search_memory. It was not deleted.",
      });
    } catch (error) {
      return reply({ ok: false, error: sanitizeError(error) }, true);
    }
  },
);

// ── query ────────────────────────────────────────────────────────────────────
server.tool(
  "query",
  // The table layout lives HERE because the description is the only thing every model
  // reads. Without it a model guesses column names (`content`, `text`) that do not exist.
  "Read from the memory database with one SQL SELECT (or WITH ... SELECT). Nothing can be changed with this tool. Prefer search_memory for finding memories; use this for exact questions search cannot answer: counts, lists, everything about one entity, an exact word or phrase, or a date range.\n" +
    "Tables:\n" +
    "- observations(id, entity_id, observation_text, observation_type, importance 0-1, tags text[], metadata jsonb, source_type, created_at, embedding): the memories. The text is in observation_text; there is no 'content' or 'text' column. Do not select the embedding column: it is 768 numbers per row.\n" +
    "- entities(id, name, entity_type, observation_count, created_at): the person, project or topic each memory is filed under. Join with observations.entity_id = entities.id.\n" +
    "- entity_aliases(alias, entity_id): other names for an entity.\n" +
    "- observations_archive: older, replaced copies of memories. Rarely needed.\n" +
    "Forgotten memories stay in the table with metadata->>'forgotten' = 'true'. Leave them out unless the user asks about forgotten memories: add AND COALESCE(o.metadata->>'forgotten','') <> 'true'.\n" +
    "Keyword search example: SELECT o.id, e.name AS entity, o.observation_text, o.created_at FROM observations o JOIN entities e ON e.id = o.entity_id WHERE o.observation_text ILIKE $1 AND COALESCE(o.metadata->>'forgotten','') <> 'true' ORDER BY o.created_at DESC LIMIT 10, with params [\"%Lisbon%\"].\n" +
    "created_at is the user's local time with no time zone; compare it with now()::timestamp. Always add a LIMIT. To save a memory use remember, not SQL.",
  {
    sql: z.string().describe("One SELECT statement. Use $1, $2, ... for values and pass them in params."),
    params: paramsSchema,
  },
  async ({ sql: text, params }): Promise<ToolResult> => {
    const normalized = normalizeSql(text);
    if (!normalized.startsWith("select") && !normalized.startsWith("with")) {
      return reply({ error: "query only reads: the statement must start with SELECT or WITH. To save a memory use remember; to correct one use mutate." }, true);
    }
    if (hasMultipleStatements(text)) {
      return reply({ error: "Only one statement at a time is allowed." }, true);
    }
    try {
      const result = await runInTransaction(true, text, params);
      // After COMMIT: the transaction above is READ ONLY, so the log cannot be written inside it.
      logServedRows(text, normalized, result.rows);
      return reply(result);
    } catch (error) {
      return reply({ error: sanitizeError(error) }, true);
    }
  },
);

// ── mutate ───────────────────────────────────────────────────────────────────
server.tool(
  "mutate",
  "Correct existing memory data with one SQL INSERT or UPDATE. This is a maintenance tool: only use it when the user asks for a correction that remember and forget cannot do, such as fixing a typo in a saved memory, changing its importance, or renaming an entity. Find the row with query or search_memory first, and tell the user what you are about to change.\n" +
    "Limits, on purpose: it will NOT insert new memories (INSERT INTO observations is refused: use remember). An UPDATE or DELETE must have a WHERE clause. DELETE is refused by the database itself: memories are never deleted here, so to remove one from view use forget. Only one statement per call. See the query tool for the table layout.\n" +
    "Example: UPDATE observations SET observation_text = $1 WHERE id = $2, with params [\"corrected text\", 123]. Returns the number of rows changed and any RETURNING rows.",
  {
    sql: z.string().describe("One INSERT or UPDATE statement. Use $1, $2, ... for values and pass them in params."),
    params: paramsSchema,
  },
  async ({ sql: text, params }): Promise<ToolResult> => {
    const normalized = normalizeSql(text);
    if (!isRowWritingStatement(normalized)) {
      return reply({ error: "mutate only accepts INSERT, UPDATE or DELETE (or a WITH ... that writes). Use query to read. Changing tables or indexes is not available from this server." }, true);
    }
    if (hasMultipleStatements(text)) {
      return reply({ error: "Only one statement at a time is allowed." }, true);
    }
    // New memories go through remember, which keeps the entity link, the entity's
    // counter, the type vocabulary and the length cap. See isObservationInsert.
    if (isObservationInsert(normalized)) {
      return reply({ error: "mutate does not insert into observations. Save a memory with the remember tool (entity, text, type). Nothing was changed." }, true);
    }
    // A bare `DELETE FROM observations` or `UPDATE observations SET ...` touches every row.
    // Matched ANYWHERE in the statement, because a writing CTE can hide one inside
    // (`WITH x AS (DELETE FROM t RETURNING *) ...`).
    if (isUnqualifiedWrite(text)) {
      return reply({ error: "An UPDATE or DELETE without a WHERE clause is blocked, because it would change every row. Add a WHERE clause. Nothing was changed." }, true);
    }
    try {
      return reply(await runInTransaction(false, text, params));
    } catch (error) {
      const message = sanitizeError(error);
      const denied = /permission denied/i.test(message);
      return reply({
        error: message,
        hint: denied
          ? "The database refused this: this server's database role is not allowed to do it (for example, it can never DELETE). Nothing was changed. To hide a memory, use forget."
          : "Nothing was changed.",
      }, true);
    }
  },
);

async function shutdown() {
  try {
    await sql.close({ timeout: 2 });
  } catch {
    // exiting anyway
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`${SERVER_NAME}: running on stdio (database ${dbTarget}, src=${configSource}; embeddings ${embedModel()} at ${embedUrl()})`);
  if (credentialOnArgv) {
    console.error(
      `${SERVER_NAME}: WARNING - the connection string arrived as a command-line argument and` +
        " contains a password, which any process on this machine can read via `ps`." +
        " Pass it as the DATABASE_URL environment variable instead.",
    );
  }
  // Startup probe AFTER the transport is up, so a database that is down delays nothing.
  // A parseable-but-wrong string passes validation and only fails here - that is the
  // moment to say so, not the first tool call minutes later. On failure the server keeps
  // serving: each tool call reports its own error, and the client reconnects when
  // Postgres comes back.
  //
  // ONE timeout is not an outage: a single slow connect on a busy machine would write
  // FAIL, and FAIL is sticky. So: retry before reporting, and keep probing after a FAIL
  // so the status file returns to OK on its own when Postgres does.
  const okDetail = `connected ${dbTarget} src=${configSource}${credentialOnArgv ? " CREDENTIAL-ON-ARGV" : ""}`;
  let lastError: unknown;
  for (const [i, delay] of STARTUP_PROBE_DELAYS_MS.entries()) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      await sql.unsafe("SELECT 1");
      writeStatus("OK", i === 0 ? okDetail : `${okDetail} (after ${i + 1} probes)`);
      return;
    } catch (error) {
      lastError = error;
      console.error(`${SERVER_NAME}: startup probe ${i + 1}/${STARTUP_PROBE_DELAYS_MS.length} failed - ${sanitizeError(error)}`);
    }
  }
  writeStatus("FAIL", `connect: ${sanitizeError(lastError).slice(0, 140)}`);
  console.error(`${SERVER_NAME}: startup connection probe FAILED - ${sanitizeError(lastError)}`);
  const recovery = setInterval(async () => {
    try {
      await sql.unsafe("SELECT 1");
      writeStatus("OK", `${okDetail} (recovered after startup FAIL)`);
      clearInterval(recovery);
    } catch {
      /* still down; the FAIL already on file says so */
    }
  }, RECOVERY_PROBE_MS);
  recovery.unref();
}

main().catch((error) => {
  console.error("Fatal error:", sanitizeError(error));
  process.exit(1);
});
