/**
 * Process entry point: validates env config with zod, starts the server and shuts down
 * gracefully (stop accepting, let in-flight finish, force-close after 5 s).
 */
import { z } from 'zod';
import { ALLOWED_STATUSES, MAX_DELAY_MS } from './behaviour.ts';
import { createMockServer } from './server.ts';

const envSchema = z.object({
  MOCK_HOST: z.string().min(1).default('127.0.0.1'),
  MOCK_PORT: z.coerce.number().int().min(0).max(65535).default(4010),
  MOCK_API_KEY: z.string().min(1).optional(),
  MOCK_MODELS: z
    .string()
    .default('mock-small,mock-large')
    .transform((s) =>
      s
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m.length > 0),
    )
    .refine((m) => m.length > 0, 'MOCK_MODELS must list at least one model'),
  MOCK_EMBEDDING_MODELS: z
    .string()
    .default('mock-embed')
    .transform((s) =>
      s
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m.length > 0),
    ),
  MOCK_LATENCY_MS: z.coerce.number().int().min(0).max(MAX_DELAY_MS).default(0),
  MOCK_CHUNK_DELAY_MS: z.coerce.number().int().min(0).max(MAX_DELAY_MS).default(0),
  MOCK_STATUS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce
      .number()
      .refine((n) => (ALLOWED_STATUSES as readonly number[]).includes(n), {
        message: `MOCK_STATUS must be one of ${ALLOWED_STATUSES.join(', ')}`,
      })
      .optional(),
  ),
});

const env = envSchema.parse(process.env);

const { server } = createMockServer({
  apiKey: env.MOCK_API_KEY,
  models: env.MOCK_MODELS,
  embeddingModels: env.MOCK_EMBEDDING_MODELS,
  latencyMs: env.MOCK_LATENCY_MS,
  chunkDelayMs: env.MOCK_CHUNK_DELAY_MS,
  status: env.MOCK_STATUS,
});

server.listen(env.MOCK_PORT, env.MOCK_HOST, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : env.MOCK_PORT;
  console.log(
    `mock-provider listening on http://${env.MOCK_HOST}:${port} ` +
      `(models: ${env.MOCK_MODELS.join(', ')}; auth: ${env.MOCK_API_KEY ? 'on' : 'off'})`,
  );
});

function shutdown(): void {
  const force = setTimeout(() => server.closeAllConnections(), 5000);
  force.unref();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
