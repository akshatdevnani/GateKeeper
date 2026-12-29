import type { FastifyInstance } from 'fastify';
import type { Catalogue } from '../catalogue.ts';
import { MODEL_CREATED } from '../catalogue.ts';
import { ALIASES } from '../routing.ts';

export function modelRoutes(app: FastifyInstance, catalogue: Catalogue): void {
  app.get('/v1/models', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
    const models = catalogue.list().map((m) => ({
      id: m.publicId,
      object: 'model',
      created: MODEL_CREATED,
      owned_by: m.provider.id,
    }));
    // Aliases only make sense when there is at least one chat model behind them.
    const aliases = catalogue.chatModels().length
      ? ALIASES.map((id) => ({
          id,
          object: 'model',
          created: MODEL_CREATED,
          owned_by: 'gatekeeper',
        }))
      : [];
    return { object: 'list', data: [...models, ...aliases] };
  });
}
