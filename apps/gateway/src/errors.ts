import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface ErrorDetails {
  type?: string;
  code?: string | null;
  param?: string | null;
  /** Show the message even for 5xx. Only set for messages known to be safe. */
  expose?: boolean;
  /** Response headers; only the forwarded allowlist is sent. */
  headers?: Record<string, string | number | undefined>;
}

const FORWARDED_HEADERS = new Set([
  'retry-after',
  'www-authenticate',
  'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-reset-requests',
  'x-ratelimit-limit-tokens',
  'x-ratelimit-remaining-tokens',
  'x-ratelimit-reset-tokens',
]);

export class ApiError extends Error {
  readonly status: number;
  readonly type: string;
  readonly code: string | null;
  readonly param: string | null;
  readonly expose: boolean;
  readonly headers: Record<string, string | number | undefined>;

  constructor(status: number, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.type = details.type ?? defaultType(status);
    this.code = details.code ?? defaultCode(status);
    this.param = details.param ?? null;
    this.expose = details.expose ?? false;
    this.headers = details.headers ?? {};
  }
}

function defaultType(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

function defaultCode(status: number): string | null {
  return status === 401 ? 'invalid_api_key' : null;
}

function validStatus(status: number): number {
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

function sanitizedMessage(status: number, requestId: string): string {
  return status === 502 || status === 503 || status === 504
    ? `Upstream unavailable. Request id: ${requestId}.`
    : `Internal error. Request id: ${requestId}.`;
}

function pickHeaders(headers: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (typeof headers !== 'object' || headers === null) return out;
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (FORWARDED_HEADERS.has(key) && (typeof value === 'string' || typeof value === 'number')) {
      out[key] = value;
    }
  }
  return out;
}

const sentErrors = new WeakMap<FastifyReply, { status: number; code: string | null }>();

/** The status and public code `sendOpenAIError` put on this reply, if it sent an error. */
export function sentError(
  reply: FastifyReply,
): { status: number; code: string | null } | undefined {
  return sentErrors.get(reply);
}

export function sendOpenAIError(
  reply: FastifyReply,
  rawStatus: number,
  message: string,
  details: ErrorDetails = {},
): FastifyReply {
  const status = validStatus(rawStatus);
  const safeMessage =
    status >= 500 && details.expose !== true ? sanitizedMessage(status, reply.request.id) : message;
  const code = details.code === undefined ? defaultCode(status) : details.code;
  sentErrors.set(reply, { status, code });
  void reply.headers(pickHeaders(details.headers));
  return reply
    .code(status)
    .header('cache-control', 'no-store')
    .send({
      error: {
        message: safeMessage,
        type: details.type ?? defaultType(status),
        param: details.param ?? null,
        code,
      },
    });
}

/** Fastify's internal `FST_ERR_*` codes are not part of our public API; map them to stable ones. */
function publicClientCode(code: unknown): string | null {
  if (typeof code !== 'string') return null;
  if (code === 'FST_ERR_BAD_URL') return 'invalid_url';
  if (code.startsWith('FST_ERR_')) return 'invalid_request';
  return code.toLowerCase();
}

/** Shared by the Fastify error handler and `frameworkErrors`. */
export function replyWithError(
  error: FastifyError | ApiError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const headers = (error as { headers?: unknown }).headers as ErrorDetails['headers'];

  if (error instanceof ApiError) {
    // Some ApiError messages derive from upstream text; log metadata only.
    request.log.info(
      { api_error: { status: error.status, code: error.code, type: error.type } },
      'api error',
    );
    sendOpenAIError(reply, error.status, error.message, {
      type: error.type,
      code: error.code,
      param: error.param,
      expose: error.expose,
      headers,
    });
    return;
  }

  const code = 'code' in error ? error.code : undefined;
  const statusCode = 'statusCode' in error ? error.statusCode : undefined;

  if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    request.log.info({ err: error }, 'request too large');
    sendOpenAIError(reply, 413, 'Request body is too large.', { code: 'request_too_large' });
    return;
  }
  if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
    request.log.info({ err: error }, 'unsupported media type');
    sendOpenAIError(reply, 415, 'Unsupported content type. Use application/json.', {
      code: 'unsupported_media_type',
    });
    return;
  }
  if (code === 'FST_ERR_CTP_INVALID_JSON_BODY' || code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
    request.log.info({ err: error }, 'invalid json');
    sendOpenAIError(reply, 400, 'The request body is not valid JSON.', { code: 'invalid_json' });
    return;
  }
  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    request.log.info({ err: error }, 'client error');
    sendOpenAIError(reply, statusCode, error.message, {
      code: publicClientCode(code),
      headers,
    });
    return;
  }

  request.log.error({ err: error }, 'unhandled error');
  sendOpenAIError(reply, typeof statusCode === 'number' ? statusCode : 500, error.message, {
    code: 'internal_error',
    headers,
  });
}

export function installErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    sendOpenAIError(reply, 404, `Unknown request URL: ${request.method} ${request.url}`, {
      code: 'not_found',
    });
  });

  app.setErrorHandler((error: FastifyError | ApiError, request: FastifyRequest, reply) => {
    replyWithError(error, request, reply);
  });
}
