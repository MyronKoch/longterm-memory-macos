# Implementation notes

Running notes for the v4 rebuild: what was decided along the way, and what a reviewer should know.

## Single schema file (sql/schema.sql)

- **How it was built.** The upstream migrations were replayed in order on an empty PostgreSQL 17 +
  pgvector cluster, then dumped with `pg_dump --no-owner --no-privileges`. The replayed files were the
  02/03 tables and views, then migration_003, 004, 005, 010, 011 and 012, then vocab.sql. Nobody
  hand-wrote the result, so it cannot drift from what the migrations produce.
- **Checked against a running database.** The dump was diffed table by table against a long-running
  production instance of the same system. The diff found five things the migrations alone do not
  create, and they were added:
  - the 0 to 1 importance CHECK on both observation tables;
  - the archive table's primary key;
  - four archive columns (content_hash, embedding_model, embedding_dim, embedded_at);
  - GIN indexes on metadata (both tables) and on archive tags;
  - `observation_reads.session_id`.
  The remaining differences are extra indexes, which are harmless.
- **Left out on purpose:**
  - The rows of the two legacy vocabulary maps. They translate one long-running install's old labels; a fresh install has none.
  - The data-cleanup migrations (002, 006-009). They repair old rows and have nothing to do on an
    empty database; the only DDL among them, the case-insensitive unique index on entity names, is
    included.
  - The remote-save function (013) and the usage-scoring trial (014): neither applies to a local install.
  - `04_extended_tables.sql` (projects, sessions, insights and others). Nothing in this repo reads
    those tables (checked with grep). The dashboard's "insights" is a list it builds in memory, not a table.
- **Fresh installs only.** `schema.sql` is a dump, not a migration. The installer applies it only when
  `public.observations` does not exist yet, and otherwise leaves an existing database untouched. An
  upgrade path for 3.x databases is still to do.
- **Restricted role.** `06_create_mcp_role.sql` now also grants:
  - SELECT on the alias, vocabulary and ledger tables;
  - SELECT and INSERT on the read log, plus its sequence.
  It still has no DELETE, TRUNCATE or DDL anywhere.

## Verified (2026-12-27, throwaway cluster on port 55432; no real data touched)

- The schema and role apply cleanly to an empty database.
- As `ltm_mcp`, DELETE and TRUNCATE on observations are both false. A DELETE is refused with
  "permission denied".
- Deleting an entity that still has a memory is refused by `observations_entity_id_fkey`, and the
  memory survives. No foreign key cascades.
- The upstream SDK test suites pass against this schema: 43 of 43 (remember, reads, ranking). Each
  test runs in a transaction that is rolled back.
- Upstream `remember()`, run as `ltm_mcp`, wrote a memory and created its entity.

## Hardened MCP server (pg-memory-mcp + sdk/)

The server was replaced by a port of the upstream hardened server, and the upstream SDK now lives in
`sdk/`. The server is the only thing that writes memories, and it does so through `sdk/remember.ts`.

- **Runs under Bun, ships as one binary.** `bun run build` in `pg-memory-mcp/` compiles
  `dist/longterm-memory-mcp` (about 64 MB, not committed). The `pg` package is gone: every database
  call uses Bun's built-in SQL client.
- **Five tools:** `remember`, `search_memory`, `forget`, `query`, `mutate`. The general `sql` tool was
  dropped; nothing in the server can run schema statements.
  - `search_memory` wraps `sdk/recall.ts` and returns id, entity, text, type, importance, created_at
    and similarity. If the embedding service does not answer, it says so in a `warning` instead of
    returning a confident empty list, and reports similarity as null.
  - `forget` never deletes (the `ltm_mcp` role cannot). It sets `metadata.forgotten`, `forgotten_at`
    and `forgotten_reason`, and `recall()` leaves those rows out. `query` still sees them.
  - `mutate` refuses `INSERT INTO observations`, a write with no WHERE, and more than one statement.
- **Embedding service is configured in one file,** `sdk/embed.ts`: `LTM_EMBED_URL` (default Ollama's
  OpenAI-compatible endpoint, `http://127.0.0.1:11434/v1/embeddings`) and `LTM_EMBED_MODEL` (default
  `embeddinggemma`). Both the write and the search import it, and the configured model name is stored
  in `observations.embedding_model`. Anything that is not exactly 768 finite numbers is treated as "no
  embedding".
- **Health file** is `~/Library/Application Support/longterm-memory/mcp.status` (`OK` or `FAIL`, a
  timestamp, host:port/database, never credentials), with `mcp.fail.log` beside it.
- **Excluded folders** come from `LTM_EXCLUDED_FOLDERS` (colon-separated, default empty).
- **`LTM_MACHINE`** replaces the upstream machine variable; the default is the short hostname.

Decisions that were not in the brief:

- **Forgetting clears `content_hash`.** `remember()` returns the existing row when the same text is
  saved twice. Without clearing the hash, a user who forgot a fact and later stated it again would get
  the hidden row back and the fact would stay invisible. Tested in `sdk/forget.test.ts`.
- **Database tests are opt-in.** Upstream tests default to the live database on port 5432 and rely on
  rollback. Here they run only when `LTM_PG_DATABASE` is set (`sdk/testdb.ts`) and otherwise skip with
  a printed reason, so `bun test` on a user's machine can never touch their memories.
- **One statement, one reserved connection.** `query` and `mutate` reserve a connection and send
  `BEGIN` / `COMMIT` themselves (read-only for `query`, enforced by Postgres), with a 30 second
  `SET LOCAL statement_timeout`. An SQL error inside the transaction was verified to come back as a
  normal error on Bun 1.3.14.
- **No pool error handler.** Upstream needed one because an idle connection dying crashed the process.
  Bun's client reconnects on the next query; verified by terminating the server's backends mid-session.
- **Parent-process lookup (`ps`) removed.** It only decorated the failure log. Writer stamping never
  used it: `writer_id` is `mcp:<name of the folder the server runs in>`, as upstream. The failure log
  keeps the pid and parent pid. Under Claude Desktop the working folder is whatever the app starts
  the extension in, so the stamp there says little; a caller-supplied `writer_id` is still kept only
  as `claimed_writer_id`.
- **Legacy source names trimmed.** `sdk/vocab.ts` keeps the eight types, the four sources and the
  general type synonyms (so a model that sends "preference" or "fact" is normalized, not refused).
  The source synonyms that only described one long-running install were removed.
- **`created_at` in `search_memory` is printed as local wall-clock time with no zone.** The column is
  `timestamp without time zone`, and Bun returns it as a Date built as if it were UTC, so an ISO string
  with "Z" would be hours off.
- **`isDDLBlocked` is kept but unused.** With no `sql` tool nothing calls it. It stays with its tests
  because they are the regression tests for the comment-welding bypass that every other guard relies on.
- **`pg-memory-mcp` test script is `bun test ./src ../sdk`,** not plain `bun test`. A `bunfig.toml`
  with `[test] root = ".."` was tried first so that plain `bun test` would cover the SDK, but with a
  root set Bun 1.3.14 skips the tests under the current folder. `bun test` at the repo root runs
  everything.

Could not do, or left alone:

- `recall()` still accepts `includeArchive`, but the `all_observations` view in `schema.sql` has no
  type, importance, tags or metadata columns, so that option fails against this schema. The server
  never uses it.
- CI (`.github/workflows/ci.yml`) was not changed. Its guards job still passes as written; it does not
  run the SDK database suites or the binary smoke test.

Verified (2026-12-27, Bun 1.3.14, throwaway cluster on port 55432, embeddings from a local
embeddinggemma-300m):

- `bunx tsc --noEmit` in `pg-memory-mcp/`: no errors.
- `bun test` at the repo root: 79 pass, 0 fail (32 guard tests, 47 SDK tests, 21 of them against the
  database). With no `LTM_PG_DATABASE`: 58 pass, 21 skipped.
- The compiled binary over stdio, connected as `ltm_mcp`: `tools/list` returns exactly the five tools;
  `remember` stored and embedded a fact; `search_memory` found it from a paraphrase (similarity 0.63);
  a `DELETE` through `mutate` was refused by the database ("permission denied"); `forget` hid the row
  from `search_memory` while `query` showed it still present and flagged.

## Command-line subcommands (same binary)

`dist/longterm-memory-mcp` with no argument is the MCP server, unchanged. With an argument it is a
one-shot tool, so the installer and a scheduled job need nothing but the one binary.

- **`embed-backlog [--limit N]`** (default 200) embeds active memories whose embedding is NULL, oldest
  first, in batches of 25, and writes the four embedding columns. Forgotten memories are skipped and
  not counted. It prints one line and stores the same line in
  `~/Library/Application Support/longterm-memory/embed.status`:
  - `OK embedded=N failed=N remaining=N`, exit 0;
  - `SKIP embedder unreachable remaining=N`, exit 0, when the embedding service does not answer one
    probe (nothing is attempted, so a service that is not running yet raises no alarm);
  - `FAIL <message>`, exit 1, for a database or argument error.
  The core is `sdk/backlog.ts`, so it is tested without the binary.
- **`selftest`** prints `PASS` or `FAIL <reason>` for: database reachable (with current_user), schema
  present (`schema_version` has `kit_1`), the role cannot DELETE, the embedder returns exactly 768
  numbers, and search runs. Then `SELFTEST OK` (exit 0) or `SELFTEST FAILED` (exit 1).
- **`--version`** prints the version from `pg-memory-mcp/package.json`. The file is imported and the
  bundler inlines it, so the server's reported version and this flag cannot drift apart.

Decisions that were not in the brief:

- **Subcommands read the database from `DATABASE_URL` only.** The server still accepts the connection
  string as its first argument; a subcommand's first argument is the command name.
- **selftest runs inside one READ ONLY transaction** and calls recall with read logging off, so
  Postgres itself refuses any write. Each check sits behind a savepoint, so one failure does not turn
  the later checks into "transaction is aborted".
- **Embedding settings are now read when used, not when the module loads** (`embedUrl()`,
  `embedModel()` in `sdk/embed.ts`). That is what lets the tests point the SDK at a stub server on a
  random port. Still one place.
- **A backlog row that loses a race is not counted.** The UPDATE only applies while the embedding is
  still NULL, so two runs at once cannot overwrite each other.
- **With an empty backlog the embedding service is not contacted,** so the line is `OK ... remaining=0`
  even when the service is down.
- **`embed.status` holds the printed line, then a `#` line with the time.** The first line is exactly
  what was printed.
- **`--help` was added** (also `-h`, `help`). Before, any unknown first argument was treated as a
  connection string and recorded as a failed server launch.
- `src/config.ts` now holds the connection-string check and the state folder, shared by the server and
  the subcommands.

Verified (2026-12-27, Bun 1.3.14, fresh scratch database on port 55432 with `schema.sql` and
`06_create_mcp_role.sql`):

- `bunx tsc --noEmit`: no errors. `bun test` at the repo root: 92 pass, 0 fail, with no embedding
  service running (the backlog tests start their own stub).
- Removing the forgotten filter from the backlog query makes the "skips a forgotten memory" test fail,
  so that test is not hollow.
- The binary, connected as `ltm_mcp`: `selftest` passed all five checks and changed no row counts;
  as a superuser it failed the DELETE check and exited 1. `embed-backlog` printed
  `SKIP embedder unreachable remaining=2` (exit 0) with the service unreachable, then
  `OK embedded=2 failed=0 remaining=0` with it up, leaving the forgotten row unembedded; a bad
  database address gave `FAIL` and exit 1. `search_memory` then found the backfilled rows.

## Known gaps (later PRs)

- `install.sh` still does not create the `ltm_mcp` role or wire the MCP server to it, even though the
  README describes that as the default. The installer rewrite fixes this with a generated password.
- Nothing schedules `embed-backlog` yet; the installer rewrite adds the scheduled job.
- The installer, `scripts/ollama_embeddings.py` and the docs still name `nomic-embed-text`, while the
  server now defaults to `embeddinggemma` (see "Hardened MCP server" below). The two models produce
  different vector spaces, so they must not be mixed in one database. The installer rewrite has to
  pick one model for both the server and the backfill.
- README, AGENT.md, docs/ and `config/claude_desktop_config.json` still describe the old server
  (`uvx postgres-mcp`, or the query / mutate / sql tools). They are updated with the installer and
  the Desktop Extension packaging.
