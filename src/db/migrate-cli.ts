#!/usr/bin/env node
import { Pool } from 'pg';
import { runMigrations } from './migrate';
import { config } from '../config';

/** Standalone entry point for `npm run migrate`. */
async function main(): Promise<void> {
  const pool = new Pool({ connectionString: config.databaseUrl });

  try {
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error('[migrate] failed:', err);
  process.exit(1);
});
