/**
 * testdb.ts - the database handle the integration tests share.
 *
 * OPT-IN, ON PURPOSE. The integration suites write rows (inside transactions that are
 * always rolled back), and on a user's machine the default Postgres port holds their
 * real memories. So nothing here has a default target: the suites run only when
 * LTM_PG_DATABASE names a database, and otherwise SKIP LOUDLY. A quiet skip would be
 * indistinguishable from a pass, so the reason is printed.
 *
 *   LTM_PG_HOST=127.0.0.1 LTM_PG_PORT=55432 LTM_PG_DATABASE=ltm_test LTM_PG_USER=me bun test
 *
 * Point it at a scratch database that has sql/schema.sql applied.
 */
import { SQL } from 'bun';
import { describe } from 'bun:test';
import { userInfo } from 'node:os';

const database = process.env.LTM_PG_DATABASE;
const host = process.env.LTM_PG_HOST || '127.0.0.1';
const port = Number(process.env.LTM_PG_PORT || 5432);

export const pg = new SQL({
  hostname: host,
  port,
  database: database || 'postgres',
  username: process.env.LTM_PG_USER || userInfo().username,
  password: process.env.LTM_PG_PASSWORD || '',
});

let up = false;
if (!database) {
  console.warn(
    '\n  SKIPPING the database integration suites: LTM_PG_DATABASE is not set.\n' +
      '  They are skipped, NOT passed. Set LTM_PG_HOST, LTM_PG_PORT, LTM_PG_DATABASE and\n' +
      '  LTM_PG_USER to a scratch database with sql/schema.sql applied to run them.\n',
  );
} else {
  try {
    // `new SQL(...)` is lazy, so the only honest way to know is to issue a query.
    await pg`SELECT 1`;
    up = true;
  } catch (e) {
    console.warn(
      `\n  SKIPPING the database integration suites: no Postgres at ${host}:${port}/${database}\n` +
        `  (${e instanceof Error ? e.message : String(e)})\n` +
        '  They are skipped, NOT passed.\n',
    );
  }
}

export const DB_UP = up;
/** Skips a whole suite when there is no database, instead of failing every test in it. */
export const dbDescribe = describe.skipIf(!DB_UP);

const ROLLBACK = Symbol('rollback');

/** Run fn inside a transaction and always roll back, so tests never persist anything. */
export async function inRollback<T>(fn: (tx: any) => Promise<T>): Promise<T> {
  let out!: T;
  try {
    await pg.begin(async (tx: any) => {
      out = await fn(tx);
      throw ROLLBACK; // force rollback
    });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  return out;
}

export const uniqueName = (n: string) => `__test_${n}_${process.pid}`;
