/**
 * /admin/*: tenant and key management for operators. Registered only when ADMIN_TOKEN is set;
 * otherwise these paths do not exist and answer the normal 404. Tenant keys do not work here.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { ApiError } from '../errors.ts';
import {
  DomainError,
  PLANS,
  createKey,
  createTenant,
  getTenant,
  listKeys,
  listTenants,
  revokeKeyWithHash,
  updateTenant,
} from '../db/repo.ts';

export interface AdminRouteOptions {
  pool: pg.Pool;
  adminToken: string;
  /** Drops a revoked key (by hash) from this replica's auth cache so revocation is immediate here. */
  evictKeyHash: (keyHash: Buffer) => void;
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveInt = z.number().int().min(1).max(2_147_483_647);

const createTenantBody = z.strictObject({
  name: z.string().trim().min(1).max(200),
  plan: z.enum(PLANS),
  monthly_budget_micros: money,
  prompt_logging: z.boolean().optional(),
  cache_exact: z.boolean().optional(),
  cache_semantic: z.boolean().optional(),
});

const patchTenantBody = z.strictObject({
  plan: z.enum(PLANS).optional(),
  monthly_budget_micros: money.optional(),
  prompt_logging: z.boolean().optional(),
  cache_exact: z.boolean().optional(),
  cache_semantic: z.boolean().optional(),
  disabled: z.boolean().optional(),
});

const createKeyBody = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  rpm: positiveInt,
  burst: positiveInt,
  debug_trace: z.boolean().optional(),
});

const idParam = z.object({ id: z.uuid() });

function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const param = issue && issue.path.length > 0 ? issue.path.join('.') : null;
  throw new ApiError(400, `${param ? `${param}: ` : ''}${issue?.message ?? 'Invalid request.'}`, {
    code: 'invalid_request_body',
    param,
  });
}

/** Repository failures become the matching OpenAI-shaped 400/404. */
async function mapDomainErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DomainError) {
      throw err.kind === 'not_found'
        ? new ApiError(404, err.message, { code: 'not_found' })
        : new ApiError(400, err.message, { code: 'invalid_request_body' });
    }
    throw err;
  }
}

export function adminRoutes(app: FastifyInstance, opts: AdminRouteOptions): void {
  const expected = sha256(opts.adminToken);

  void app.register((scope, _options, done) => {
    scope.addHook('onRequest', async (request, reply) => {
      void reply.header('cache-control', 'no-store');
      const header = request.headers.authorization;
      const token =
        header === undefined ? undefined : /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header)?.[1];
      if (token === undefined || !timingSafeEqual(sha256(token), expected)) {
        throw new ApiError(401, 'Invalid admin token.', {
          headers: { 'www-authenticate': 'Bearer' },
        });
      }
    });

    scope.post('/admin/tenants', async (request, reply) => {
      const body = parse(createTenantBody, request.body);
      const tenant = await mapDomainErrors(() =>
        createTenant(opts.pool, {
          name: body.name,
          plan: body.plan,
          monthlyBudgetMicros: body.monthly_budget_micros,
          promptLogging: body.prompt_logging,
          cacheExact: body.cache_exact,
          cacheSemantic: body.cache_semantic,
        }),
      );
      return reply.code(201).send(tenant);
    });

    scope.get('/admin/tenants', async () => ({
      object: 'list',
      data: await listTenants(opts.pool),
    }));

    scope.get('/admin/tenants/:id', async (request) => {
      const { id } = parse(idParam, request.params);
      const tenant = await getTenant(opts.pool, id);
      if (!tenant) throw new ApiError(404, 'Tenant not found', { code: 'not_found' });
      return tenant;
    });

    scope.patch('/admin/tenants/:id', async (request) => {
      const { id } = parse(idParam, request.params);
      const body = parse(patchTenantBody, request.body);
      if (Object.keys(body).length === 0) {
        throw new ApiError(400, 'The body must contain at least one field.', {
          code: 'invalid_request_body',
        });
      }
      return mapDomainErrors(() =>
        updateTenant(opts.pool, id, {
          plan: body.plan,
          monthlyBudgetMicros: body.monthly_budget_micros,
          promptLogging: body.prompt_logging,
          cacheExact: body.cache_exact,
          cacheSemantic: body.cache_semantic,
          disabled: body.disabled,
        }),
      );
    });

    scope.post('/admin/tenants/:id/keys', async (request, reply) => {
      const { id } = parse(idParam, request.params);
      const body = parse(createKeyBody, request.body);
      const { key, info } = await mapDomainErrors(() =>
        createKey(opts.pool, {
          tenantId: id,
          name: body.name,
          rpm: body.rpm,
          burst: body.burst,
          debugTrace: body.debug_trace,
        }),
      );
      // The only response that ever contains the raw key.
      return reply
        .code(201)
        .header('cache-control', 'no-store')
        .send({ ...info, key });
    });

    scope.get('/admin/tenants/:id/keys', async (request) => {
      const { id } = parse(idParam, request.params);
      if (!(await getTenant(opts.pool, id))) {
        throw new ApiError(404, 'Tenant not found', { code: 'not_found' });
      }
      return { object: 'list', data: await listKeys(opts.pool, id) };
    });

    scope.post('/admin/keys/:id/revoke', async (request) => {
      const { id } = parse(idParam, request.params);
      const { info, keyHash } = await mapDomainErrors(() => revokeKeyWithHash(opts.pool, id));
      opts.evictKeyHash(keyHash);
      return info;
    });

    done();
  });
}
