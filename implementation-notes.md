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

## Known gaps (later PRs)

- `install.sh` still does not create the `ltm_mcp` role or wire the MCP server to it, even though the
  README describes that as the default. The installer rewrite fixes this with a generated password.
- The MCP server in this repo still has only query / mutate / sql. The upstream `remember` tool and
  its guards come next.
