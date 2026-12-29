/**
 * The mock provider's HTTP server (raw node:http: no framework, so per-request timing and
 * socket control stay explicit). It mimics the OpenAI chat API closely enough for the real
 * `openai` SDK, plus knobs (see behaviour.ts) to simulate slow, failing or dying providers.
 * `createMockServer` only builds the server; callers decide when/where to listen (tests use
 * port 0).
 */
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { BehaviourError, parseBehaviour } from './behaviour.ts';
import type { Behaviour } from './behaviour.ts';
import { buildCompletion, buildStreamChunks } from './completion.ts';
import { buildEmbeddings, embeddingsBodySchema } from './embeddings.ts';
import { sleep, sseFrame, writeFrames } from './sse.ts';

export interface MockOptions {
  /** If set, `Authorization: Bearer <apiKey>` is required on /v1/*. */
  apiKey?: string | undefined;
  models: string[];
  /** Models served by /v1/embeddings. Default `['mock-embed']`. */
  embeddingModels?: string[] | undefined;
  latencyMs: number;
  chunkDelayMs: number;
  /** Instance-wide forced error status ("this provider is down"). */
  status?: number | undefined;
}

export interface MockStats {
  requests: number;
  completed: number;
  aborted: number;
  errors: number;
}

const MAX_BODY_BYTES = 1024 * 1024;
const MODEL_CREATED = 1700000000;

const ERROR_KINDS: Record<number, { type: string; code: string }> = {
  400: { type: 'invalid_request_error', code: 'invalid_request' },
  401: { type: 'invalid_request_error', code: 'invalid_api_key' },
  404: { type: 'invalid_request_error', code: 'not_found' },
  405: { type: 'invalid_request_error', code: 'method_not_allowed' },
  413: { type: 'invalid_request_error', code: 'request_too_large' },
  429: { type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  500: { type: 'api_error', code: 'server_error' },
  502: { type: 'api_error', code: 'bad_gateway' },
  503: { type: 'api_error', code: 'service_unavailable' },
};

const messageSchema = z.looseObject({
  role: z.string(),
  content: z
    .union([
      z.string(),
      z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
      z.null(),
    ])
    .optional(),
});

// Shallow on purpose: the mock only needs the fields that influence its output.
const chatBodySchema = z.looseObject({
  model: z.string(),
  messages: z.array(messageSchema).min(1),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().optional() }).nullish(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  n: z.number().optional(),
});

/** Sends an OpenAI-shaped error. Defaults for type/code come from the status. */
function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  overrides: { code?: string; headers?: Record<string, string> } = {},
): void {
  const kind = ERROR_KINDS[status] ?? { type: 'api_error', code: 'server_error' };
  const body = JSON.stringify({
    error: { message, type: kind.type, param: null, code: overrides.code ?? kind.code },
  });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...overrides.headers,
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

type BodyResult = { ok: true; bytes: Buffer } | { ok: false; reason: 'too_large' | 'disconnected' };

/** Reads the body with a hard size cap so a huge request can't exhaust memory. */
function readBody(req: IncomingMessage, res: ServerResponse): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.removeAllListeners('data');
        chunks.length = 0;
        resolve({ ok: false, reason: 'too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve({ ok: true, bytes: Buffer.concat(chunks) }));
    // Client vanished mid-upload; the response 'close' handler does the accounting.
    req.on('error', () => resolve({ ok: false, reason: 'disconnected' }));
    res.once('close', () => resolve({ ok: false, reason: 'disconnected' }));
  });
}

function bearerToken(req: IncomingMessage): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  return match?.[1]?.trim();
}

export function createMockServer(opts: MockOptions): { server: http.Server; stats: MockStats } {
  const stats: MockStats = { requests: 0, completed: 0, aborted: 0, errors: 0 };
  const embeddingModels = opts.embeddingModels ?? ['mock-embed'];
  // Bumped by stats reset so requests already in flight can't pollute the fresh counters.
  let generation = 0;

  /** Handles one chat request; `markIntentional` flags deliberate socket kills (not aborts). */
  async function handleChat(
    req: IncomingMessage,
    res: ServerResponse,
    kind: 'chat' | 'embeddings',
    markIntentional: () => void,
    markError: () => void,
  ): Promise<void> {
    const fail = (
      status: number,
      message: string,
      overrides: { code?: string; headers?: Record<string, string> } = {},
    ): void => {
      markError();
      sendError(res, status, message, overrides);
    };

    if (opts.apiKey !== undefined && bearerToken(req) !== opts.apiKey) {
      return fail(401, 'Incorrect API key provided.');
    }

    let behaviour: Behaviour;
    try {
      behaviour = parseBehaviour(req.headers, {
        latencyMs: opts.latencyMs,
        chunkDelayMs: opts.chunkDelayMs,
        status: opts.status,
      });
    } catch (err) {
      if (err instanceof BehaviourError) return fail(400, err.message, { code: 'invalid_header' });
      throw err;
    }

    const body = await readBody(req, res);
    if (!body.ok) {
      if (body.reason === 'too_large') {
        // Sent via fail() so the error is counted before 'finish' fires.
        res.once('finish', () => req.destroy());
        return fail(413, 'Request body exceeds 1 MiB.', { headers: { connection: 'close' } });
      }
      markError();
      return;
    }

    // Hang and forced errors take effect before body validation so a "down" instance is
    // down for every request, however well-formed.
    if (behaviour.hang) {
      await new Promise<void>((resolve) => res.once('close', resolve));
      return;
    }
    if (behaviour.status !== undefined) {
      await sleep(res, behaviour.latencyMs);
      if (res.destroyed) return;
      const headers: Record<string, string> = {};
      if (behaviour.retryAfterSeconds !== undefined) {
        headers['retry-after'] = String(behaviour.retryAfterSeconds);
      }
      return fail(behaviour.status, `Mock error ${behaviour.status} (forced).`, { headers });
    }

    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(body.bytes);
    } catch {
      return fail(400, 'Request body is not valid UTF-8.', { code: 'invalid_body' });
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return fail(400, 'Request body is not valid JSON.', { code: 'invalid_body' });
    }
    if (kind === 'embeddings') {
      const parsedEmb = embeddingsBodySchema.safeParse(json);
      if (!parsedEmb.success) {
        const issue = parsedEmb.error.issues[0];
        const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
        return fail(400, `Invalid request body: ${where}${issue?.message ?? 'invalid'}`, {
          code: 'invalid_body',
        });
      }
      const emb = parsedEmb.data;
      if (!embeddingModels.includes(emb.model)) {
        return fail(404, `The model \`${emb.model}\` does not exist.`, { code: 'model_not_found' });
      }
      await sleep(res, behaviour.latencyMs);
      if (res.destroyed) return;
      if (behaviour.failAfterChunks !== undefined) {
        markIntentional();
        res.destroy();
        return;
      }
      return sendJson(res, 200, buildEmbeddings(emb));
    }
    const parsed = chatBodySchema.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return fail(400, `Invalid request body: ${where}${issue?.message ?? 'invalid'}`, {
        code: 'invalid_body',
      });
    }
    const request = parsed.data;
    if (request.n !== undefined && request.n !== 1) {
      return fail(400, 'Only n=1 is supported by the mock provider.', { code: 'invalid_body' });
    }
    if (!opts.models.includes(request.model)) {
      return fail(404, `The model \`${request.model}\` does not exist.`, {
        code: 'model_not_found',
      });
    }

    await sleep(res, behaviour.latencyMs);
    if (res.destroyed) return;

    const params = {
      id: `chatcmpl-mock-${randomUUID()}`,
      created: Math.floor(Date.now() / 1000),
      model: request.model,
      messages: request.messages,
      maxTokens: request.max_tokens ?? request.max_completion_tokens,
      chunks: behaviour.chunks,
      omitUsage: behaviour.omitUsage,
      includeUsage: request.stream_options?.include_usage === true,
      omitTerminal: behaviour.failAfterChunks !== undefined,
    };

    if (request.stream !== true) {
      if (behaviour.failAfterChunks !== undefined) {
        markIntentional();
        res.destroy();
        return;
      }
      return sendJson(res, 200, buildCompletion(params));
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.flushHeaders();

    // 1 role chunk + N content chunks, then cut the connection without [DONE]. A fault stream
    // never carries finish_reason or usage frames, even if the reply runs out before the cutoff.
    const limit =
      behaviour.failAfterChunks === undefined ? Infinity : 1 + behaviour.failAfterChunks;
    const outcome = await writeFrames(
      res,
      buildStreamChunks(params),
      behaviour.chunkDelayMs,
      limit,
    );
    if (outcome === 'closed') return;
    if (behaviour.failAfterChunks !== undefined) {
      markIntentional();
      res.destroy();
      return;
    }
    res.write(sseFrame('[DONE]'));
    res.end();
  }

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const method = req.method ?? 'GET';

    const route = (allowed: string): boolean => {
      if (method === allowed) return true;
      sendError(res, 405, `Method ${method} not allowed on ${path}.`, {
        headers: { allow: allowed },
      });
      return false;
    };

    const authorised = (): boolean => {
      if (opts.apiKey === undefined || bearerToken(req) === opts.apiKey) return true;
      sendError(res, 401, 'Incorrect API key provided.');
      return false;
    };

    switch (path) {
      case '/v1/chat/completions':
      case '/v1/embeddings': {
        if (!route('POST')) return;
        stats.requests++;
        const gen = generation;
        let intentional = false;
        let isError = false;
        res.once('finish', () => {
          if (gen !== generation) return;
          if (isError) stats.errors++;
          else stats.completed++;
        });
        // Fires for both normal end and abrupt disconnect; unfinished and not our doing = abort.
        res.once('close', () => {
          if (gen !== generation) return;
          if (!res.writableFinished && !intentional) stats.aborted++;
        });
        handleChat(
          req,
          res,
          path === '/v1/embeddings' ? 'embeddings' : 'chat',
          () => {
            intentional = true;
          },
          () => {
            isError = true;
          },
        ).catch(() => {
          isError = true;
          if (!res.headersSent) sendError(res, 500, 'Internal mock error.');
          else res.destroy();
        });
        return;
      }
      case '/v1/models': {
        if (!route('GET') || !authorised()) return;
        sendJson(res, 200, {
          object: 'list',
          data: opts.models.map((id) => ({
            id,
            object: 'model',
            created: MODEL_CREATED,
            owned_by: 'mock-provider',
          })),
        });
        return;
      }
      case '/_mock/stats': {
        if (!route('GET')) return;
        sendJson(res, 200, stats);
        return;
      }
      case '/_mock/stats/reset': {
        if (!route('POST')) return;
        generation++;
        stats.requests = 0;
        stats.completed = 0;
        stats.aborted = 0;
        stats.errors = 0;
        res.writeHead(204).end();
        return;
      }
      default:
        sendError(res, 404, `Unknown route ${method} ${path}.`);
    }
  });

  return { server, stats };
}
