import { Pool } from 'pg';
import Redis from 'ioredis';
import { FastifyInstance } from 'fastify';
import { buildServer } from './server';
import { config } from './config';
import { REQUIRED_TABLES } from './db/migrate';

/**
 * Regression tests for how the API reports failures it cannot fix itself.
 *
 * The deployed dashboard could not create flags because the database had no
 * tables. The API answered `POST /flags` with 409 and the message
 * `relation "flags" does not exist`, so the UI showed a conflict for what was
 * really a broken deployment. These run against a stub pool — no database
 * needed, which is the point: the failure they describe is the absence of one.
 */

const authHeaders = { 'x-api-key': config.apiKey };

interface PgFailure extends Error {
  code: string;
}

function pgError(code: string, message: string): PgFailure {
  return Object.assign(new Error(message), { code });
}

/** Minimal ioredis stand-in: every call fails, which the cache layer tolerates. */
function stubRedis(): Redis {
  const fail = () => Promise.reject(new Error('redis unavailable'));
  return {
    publish: fail,
    get: fail,
    set: fail,
    del: fail,
    ping: fail,
    quit: () => Promise.resolve('OK'),
    duplicate: () => stubRedis(),
    on: () => undefined,
    subscribe: fail,
    unsubscribe: fail,
  } as unknown as Redis;
}

function stubPool(handler: (sql: string) => unknown): Pool {
  return {
    query: async (sql: string) => handler(sql),
  } as unknown as Pool;
}

describe('POST /flags failure reporting', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    if (app) await app.close();
  });

  it('returns 500 with the cause when the flags table is missing', async () => {
    app = buildServer(
      stubPool(() => {
        throw pgError('42P01', 'relation "flags" does not exist');
      }),
      stubRedis()
    );

    const response = await app.inject({
      method: 'POST',
      url: '/flags',
      payload: { key: 'checkout-v2' },
      headers: authHeaders,
    });

    expect(response.statusCode).toBe(500);

    const body = JSON.parse(response.body);
    expect(body.error).toContain('relation "flags" does not exist');
    expect(body.code).toBe('42P01');
  });

  it('still returns 409 for a genuine duplicate key', async () => {
    app = buildServer(
      stubPool(() => {
        throw pgError('23505', 'duplicate key value violates unique constraint "flags_key_key"');
      }),
      stubRedis()
    );

    const response = await app.inject({
      method: 'POST',
      url: '/flags',
      payload: { key: 'checkout-v2' },
      headers: authHeaders,
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).error).toContain('already exists');
  });

  it('returns 400 without touching the database when the key is missing', async () => {
    const query = jest.fn();
    app = buildServer({ query } as unknown as Pool, stubRedis());

    const response = await app.inject({
      method: 'POST',
      url: '/flags',
      payload: { description: 'no key' },
      headers: authHeaders,
    });

    expect(response.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('GET /health schema reporting', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    if (app) await app.close();
  });

  it('reports degraded and names the missing tables', async () => {
    app = buildServer(
      stubPool((sql) => {
        if (sql.includes('to_regclass')) {
          return {
            rows: REQUIRED_TABLES.map((table) => ({
              table_name: table,
              present: table === 'audit_log',
            })),
          };
        }
        return { rows: [{ '?column?': 1 }] };
      }),
      stubRedis()
    );

    const response = await app.inject({ method: 'GET', url: '/health' });
    const body = JSON.parse(response.body);

    expect(body.status).toBe('degraded');
    expect(body.checks.postgres).toBe('ok');
    expect(body.checks.schema).toBe('missing_tables');
    expect(body.missingTables).toContain('flags');
  });
});
