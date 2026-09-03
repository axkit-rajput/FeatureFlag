import { Pool } from 'pg';
import { buildServer } from './server';
import { runMigrations } from './db/migrate';
import { config } from './config';

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: config.databaseUrl });

  // The schema must exist before we accept traffic, otherwise every flag and
  // segment route fails with `relation "flags" does not exist`.
  await runMigrations(pool);

  const app = buildServer(pool);

  app.listen({ port: config.port, host: '0.0.0.0' }, (err) => {
    if (err) {
      app.log.error(err);
      process.exit(1);
    }

    // Keep-alive: ping own health endpoint every 14 minutes to prevent
    // Render free tier from spinning down the server due to inactivity
    if (config.nodeEnv === 'production') {
      const KEEP_ALIVE_INTERVAL = 14 * 60 * 1000; // 14 minutes
      setInterval(async () => {
        try {
          await fetch(`http://0.0.0.0:${config.port}/health`);
        } catch {
          // Ignore errors — this is just a keep-alive ping
        }
      }, KEEP_ALIVE_INTERVAL);
    }
  });
}

main().catch((err: unknown) => {
  console.error('[startup] failed to start server:', err);
  process.exit(1);
});
