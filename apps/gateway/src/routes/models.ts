import type { FastifyInstance } from 'fastify';
import type { Catalogue } from '../catalogue.ts';
import { MODEL_CREATED } from '../catalogue.ts';

export function modelRoutes(app: FastifyInstance, catalogue: Catalogue): void {
  app.get('/v1/models', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
    return {
      object: 'list',
      data: catalogue.list().map((m) => ({
        id: m.id,
        object: 'model',
        created: MODEL_CREATED,
        owned_by: m.provider,
      })),
    };
  });
}
