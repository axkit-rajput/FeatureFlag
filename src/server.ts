import path from 'path';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import cors from '@fastify/cors';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { PgFlagStore } from './repositories/pgFlagStore';
import { CachedFlagStore, FLAG_CHANGE_CHANNEL } from './repositories/cachedFlagStore';
import {
  CreateFlagInput,
  UserContext,
  TargetingRule,
  RolloutConfig,
  Flag,
  CreateSegmentInput,
  SegmentCondition,
} from './types';
import { evaluateFlag } from './services/evaluation';
import { SegmentStore } from './repositories/segmentStore';
import { ExperimentStore } from './repositories/experimentStore';
import { AuditStore } from './repositories/auditStore';
import { config } from './config';
import { ConflictError, NotFoundError } from './errors';
import { findMissingTables } from './db/migrate';

type FlagPatchBody = Partial<Pick<Flag, 'description' | 'enabled' | 'defaultValue'>>;

/**
 * Body schemas. Fastify rejects a malformed payload with 400 before the handler
 * runs, so a missing key no longer reaches Postgres as a NOT NULL violation.
 * Unknown properties are left alone — the dashboard sends a few extras.
 */
const createFlagBodySchema = {
  type: 'object',
  required: ['key'],
  properties: {
    key: { type: 'string', minLength: 1, maxLength: 255 },
    description: { type: 'string', maxLength: 2000 },
    defaultValue: { type: 'boolean' },
  },
} as const;

const createSegmentBodySchema = {
  type: 'object',
  required: ['name'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 255 },
    conditions: { type: 'array' },
  },
} as const;

/**
 * Maps a thrown error onto a status code.
 *
 * These handlers used to funnel every error into one status — create returned
 * 409 and update returned 404 no matter the cause — so an unreachable database
 * or a missing table was reported to the dashboard as "already exists".
 */
function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  context: string
): FastifyReply {
  if (err instanceof ConflictError) {
    return reply.code(409).send({ error: err.message });
  }

  if (err instanceof NotFoundError) {
    return reply.code(404).send({ error: err.message });
  }

  request.log.error({ err }, context);

  return reply.code(500).send({
    error: err instanceof Error ? err.message : context,
    code: (err as { code?: string } | null)?.code,
  });
}

export function buildServer(pool?: Pool, redisClient?: Redis) {
  const app = Fastify({ logger: !config.isTest });

  app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });

  // Serve the dashboard SPA (built Vite output) as static files.
  // The dashboard/dist directory is copied alongside the backend at deploy time.
  const dashboardDir = path.join(__dirname, '..', 'dashboard', 'dist');
  app.register(fastifyStatic, {
    root: dashboardDir,
    prefix: '/',
    wildcard: false,
  });

  // Known API route prefixes — everything else is a dashboard SPA route.
  const apiPrefixes = [
    '/health',
    '/flags',
    '/evaluate',
    '/segments',
    '/outcomes',
    '/experiments',
    '/audit-log',
    '/stream',
  ];

  function isApiRoute(url: string): boolean {
    return apiPrefixes.some((p) => url === p || url.startsWith(p + '/') || url.startsWith(p + '?'));
  }

  app.addHook('preHandler', async (request, reply) => {
    // Skip auth for CORS preflight
    if (request.method === 'OPTIONS') return;

    // Skip auth for dashboard static assets and SPA routes
    if (!isApiRoute(request.url)) return;

    // Skip auth for health check
    if (request.url === '/health') return;

    const providedKey = request.headers['x-api-key'];
    if (providedKey !== config.apiKey) {
      // Returning the reply is how an async hook interrupts the lifecycle.
      return reply.code(401).send({ error: 'Unauthorized: missing or invalid API key' });
    }
  });

  const dbPool =
    pool ??
    new Pool({
      connectionString: config.databaseUrl,
    });

  const redis = redisClient ?? new Redis(config.redisUrl);

  const store = new CachedFlagStore(new PgFlagStore(dbPool), redis);
  const segmentStore = new SegmentStore(dbPool);
  const experimentStore = new ExperimentStore(dbPool);
  const auditStore = new AuditStore(dbPool);

  if (!redisClient) {
    app.addHook('onClose', async () => {
      await redis.quit();
    });
  }

  // --- Health Check ---

  app.get('/health', async () => {
    const checks: Record<string, string> = {};
    let missingTables: string[] = [];

    try {
      await dbPool.query('SELECT 1');
      checks.postgres = 'ok';
    } catch {
      checks.postgres = 'error';
    }

    // `SELECT 1` succeeds against a database with no tables at all, which is how
    // an unmigrated deployment managed to report itself healthy while every
    // flag route returned `relation "flags" does not exist`.
    if (checks.postgres === 'ok') {
      try {
        missingTables = await findMissingTables(dbPool);
        checks.schema = missingTables.length === 0 ? 'ok' : 'missing_tables';
      } catch {
        checks.schema = 'error';
      }
    } else {
      checks.schema = 'unknown';
    }

    try {
      await redis.ping();
      checks.redis = 'ok';
    } catch {
      checks.redis = 'error';
    }

    const healthy = Object.values(checks).every((v) => v === 'ok');

    return {
      status: healthy ? 'healthy' : 'degraded',
      checks,
      ...(missingTables.length > 0 ? { missingTables } : {}),
    };
  });

  // --- Flags CRUD ---

  app.post<{ Body: CreateFlagInput }>(
    '/flags',
    { schema: { body: createFlagBodySchema } },
    async (request, reply) => {
      try {
        const flag = await store.create(request.body);
        await auditStore.log({
          entityType: 'flag',
          entityId: flag.id,
          action: 'created',
          changes: request.body as unknown as Record<string, unknown>,
        });
        return reply.code(201).send(flag);
      } catch (err) {
        return sendError(request, reply, err, 'Failed to create flag');
      }
    }
  );

  app.get('/flags', async () => {
    return store.getAll();
  });

  app.get<{ Params: { id: string } }>('/flags/:id', async (request, reply) => {
    const flag = await store.getById(request.params.id);

    if (!flag) {
      return reply.code(404).send({ error: 'Flag not found' });
    }

    return flag;
  });

  app.patch<{ Params: { id: string }; Body: FlagPatchBody }>(
    '/flags/:id',
    async (request, reply) => {
      try {
        const flag = await store.update(request.params.id, request.body);
        await auditStore.log({
          entityType: 'flag',
          entityId: flag.id,
          action: 'updated',
          changes: request.body as unknown as Record<string, unknown>,
        });
        return flag;
      } catch (err) {
        return sendError(request, reply, err, 'Failed to update flag');
      }
    }
  );

  app.delete<{ Params: { id: string } }>('/flags/:id', async (request, reply) => {
    const deleted = await store.delete(request.params.id);

    if (!deleted) {
      return reply.code(404).send({ error: 'Flag not found' });
    }

    await auditStore.log({
      entityType: 'flag',
      entityId: request.params.id,
      action: 'deleted',
      changes: {},
    });

    reply.code(204).send();
  });

  // --- Flag Evaluation ---

  app.post<{ Params: { key: string }; Body: UserContext }>(
    '/evaluate/:key',
    async (request, reply) => {
      const flag = await store.getByKey(request.params.key);

      if (!flag) {
        return reply.code(404).send({ error: 'Flag not found' });
      }

      const allSegments = await segmentStore.getAll();
      const segmentMap = new Map(allSegments.map((s) => [s.name, s]));

      const value = evaluateFlag(flag, request.body, segmentMap);

      await experimentStore.logExposure({
        flagKey: flag.key,
        userId: request.body.userId,
        value,
      });

      return {
        key: flag.key,
        value,
      };
    }
  );

  // --- Rules & Rollout ---

  app.put<{ Params: { id: string }; Body: { rules: TargetingRule[] } }>(
    '/flags/:id/rules',
    async (request, reply) => {
      try {
        const flag = await store.setRules(request.params.id, request.body.rules);
        await auditStore.log({
          entityType: 'flag',
          entityId: flag.id,
          action: 'rules_updated',
          changes: { rules: request.body.rules as unknown as Record<string, unknown>[] },
        });
        return flag;
      } catch (err) {
        return sendError(request, reply, err, 'Failed to update targeting rules');
      }
    }
  );

  app.put<{ Params: { id: string }; Body: { rollout: RolloutConfig | null } }>(
    '/flags/:id/rollout',
    async (request, reply) => {
      try {
        const flag = await store.setRollout(request.params.id, request.body.rollout);
        await auditStore.log({
          entityType: 'flag',
          entityId: flag.id,
          action: 'rollout_updated',
          changes: { rollout: request.body.rollout as unknown as Record<string, unknown> },
        });
        return flag;
      } catch (err) {
        return sendError(request, reply, err, 'Failed to update rollout');
      }
    }
  );

  // --- Segments ---

  app.post<{ Body: CreateSegmentInput }>(
    '/segments',
    { schema: { body: createSegmentBodySchema } },
    async (request, reply) => {
      try {
        const segment = await segmentStore.create(request.body);
        await auditStore.log({
          entityType: 'segment',
          entityId: segment.id,
          action: 'created',
          changes: request.body as unknown as Record<string, unknown>,
        });
        return reply.code(201).send(segment);
      } catch (err) {
        return sendError(request, reply, err, 'Failed to create segment');
      }
    }
  );

  app.get('/segments', async () => {
    return segmentStore.getAll();
  });

  app.get<{ Params: { id: string } }>('/segments/:id', async (request, reply) => {
    const segments = await segmentStore.getAll();
    const segment = segments.find((s) => s.id === request.params.id);
    if (!segment) {
      return reply.code(404).send({ error: 'Segment not found' });
    }
    return segment;
  });

  app.put<{ Params: { id: string }; Body: { name?: string; conditions?: SegmentCondition[] } }>(
    '/segments/:id',
    async (request, reply) => {
      try {
        const segment = await segmentStore.update(request.params.id, request.body);
        await auditStore.log({
          entityType: 'segment',
          entityId: segment.id,
          action: 'updated',
          changes: request.body as unknown as Record<string, unknown>,
        });
        return segment;
      } catch (err) {
        return sendError(request, reply, err, 'Failed to update segment');
      }
    }
  );

  app.delete<{ Params: { id: string } }>('/segments/:id', async (request, reply) => {
    const deleted = await segmentStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Segment not found' });
    }
    await auditStore.log({
      entityType: 'segment',
      entityId: request.params.id,
      action: 'deleted',
      changes: {},
    });
    reply.code(204).send();
  });

  // --- Experiments ---

  app.post<{ Body: { userId: string; eventName: string } }>('/outcomes', async (request, reply) => {
    await experimentStore.logOutcome(request.body);
    reply.code(201).send({ status: 'logged' });
  });

  app.get<{ Params: { key: string }; Querystring: { event: string } }>(
    '/experiments/:key/stats',
    async (request, reply) => {
      if (!request.query.event) {
        return reply.code(400).send({ error: 'Query parameter "event" is required' });
      }
      return experimentStore.getStats(request.params.key, request.query.event);
    }
  );

  // --- Audit Log ---

  app.get<{ Params: { entityType: string; entityId: string } }>(
    '/audit-log/:entityType/:entityId',
    async (request) => {
      return auditStore.getByEntity(request.params.entityType, request.params.entityId);
    }
  );

  app.get('/audit-log', async () => {
    return auditStore.getAll(50);
  });

  // --- SSE Stream ---

  app.get('/stream', async (request, reply) => {
    reply.hijack();

    const subscriber = redis.duplicate();

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    reply.raw.write(': connected\n\n');

    await subscriber.subscribe(FLAG_CHANGE_CHANNEL);

    subscriber.on('message', (_channel, message) => {
      reply.raw.write(`data: ${message}\n\n`);
    });

    request.raw.on('close', () => {
      subscriber.unsubscribe();
      subscriber.quit();
    });
  });

  // --- SPA Fallback ---
  // Any GET request that doesn't match an API route gets the dashboard's
  // index.html so client-side routing works on page refresh / direct navigation.
  app.setNotFoundHandler(async (request, reply) => {
    if (request.method === 'GET' && !isApiRoute(request.url)) {
      return reply.sendFile('index.html', dashboardDir);
    }
    return reply.code(404).send({ error: 'Not Found' });
  });

  return app;
}
