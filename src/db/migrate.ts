import { readFileSync } from 'fs';
import path from 'path';
import { Pool } from 'pg';

/**
 * Applies db/schema.sql on boot.
 *
 * Before this existed, the schema was only ever loaded by hand (CI ran
 * `psql -f db/schema.sql`, local dev ran it manually). A fresh deployment
 * therefore came up against an empty database: /health passed, because it only
 * runs `SELECT 1`, while every flag and segment route failed with
 * `relation "flags" does not exist`.
 *
 * The statements in db/schema.sql are all `IF NOT EXISTS`, so re-running them on
 * every start is safe and cheap.
 */

/** Tables the application cannot serve traffic without. Mirrors db/schema.sql. */
export const REQUIRED_TABLES = ['flags', 'segments', 'exposures', 'outcomes', 'audit_log'] as const;

export interface MigrationLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const consoleLogger: MigrationLogger = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
};

/**
 * db/schema.sql lives outside rootDir, so it is not copied into dist/.
 * Both `dist/db/migrate.js` and `src/db/migrate.ts` sit two levels below the
 * repo root, so the same relative hop works compiled or via ts-node; cwd is
 * checked as a fallback for unusual deploy layouts.
 */
export function schemaCandidatePaths(): string[] {
  return [
    path.join(__dirname, '..', '..', 'db', 'schema.sql'),
    path.join(process.cwd(), 'db', 'schema.sql'),
  ];
}

export function loadSchemaSql(): string {
  const candidates = schemaCandidatePaths();

  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error(`Could not locate db/schema.sql. Looked in: ${candidates.join(', ')}`);
}

/**
 * Returns the subset of REQUIRED_TABLES the application cannot see.
 *
 * Uses to_regclass rather than information_schema so the check resolves names
 * through the connection's own search_path — the same resolution the real
 * queries use. Checking a hardcoded schema could report a table as missing
 * right after the migration created it, and abort a healthy boot.
 */
export async function findMissingTables(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ table_name: string; present: boolean }>(
    `SELECT t AS table_name, to_regclass(t) IS NOT NULL AS present
       FROM unnest($1::text[]) AS t`,
    [[...REQUIRED_TABLES]]
  );

  return result.rows.filter((row) => !row.present).map((row) => row.table_name);
}

export interface RunMigrationsOptions {
  /** Total attempts, so a database that is still waking up does not fail the boot. */
  attempts?: number;
  /** Base delay between attempts; grows linearly with the attempt number. */
  delayMs?: number;
  logger?: MigrationLogger;
}

export async function runMigrations(pool: Pool, options: RunMigrationsOptions = {}): Promise<void> {
  const { attempts = 5, delayMs = 2000, logger = consoleLogger } = options;
  const sql = loadSchemaSql();

  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      // No bind parameters, so pg uses the simple query protocol and runs the
      // whole multi-statement script in one round trip.
      await pool.query(sql);

      const missing = await findMissingTables(pool);
      if (missing.length > 0) {
        throw new Error(`schema applied but tables are still missing: ${missing.join(', ')}`);
      }

      logger.info(`[migrate] schema up to date (${REQUIRED_TABLES.length} tables verified)`);
      return;
    } catch (err) {
      lastError = err;
      const message = (err as Error).message;

      if (attempt === attempts) break;

      logger.warn(`[migrate] attempt ${attempt}/${attempts} failed: ${message} — retrying`);
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }

  throw new Error(`Failed to apply database schema after ${attempts} attempts`, {
    cause: lastError,
  });
}
