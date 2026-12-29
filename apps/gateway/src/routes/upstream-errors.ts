/**
 * Turns upstream failures into the gateway's own OpenAI-shaped errors, and logs them as
 * metadata only. Shared by the chat and embeddings routes. Upstream error text is never
 * forwarded except a sanitized message on a 400/422 (the request's own fault).
 */
import type { UpstreamError } from '@gatekeeper/providers';
import type { FastifyBaseLogger } from 'fastify';
import type { z } from 'zod';
import { ApiError } from '../errors.ts';
import { sanitizeUpstreamText } from '../sanitize.ts';
import type { ChatOutcome } from '../usage.ts';

const GENERIC_REJECTION = 'The upstream provider rejected the request.';

export interface Mapped {
  apiError: ApiError;
  outcome: ChatOutcome;
}

export function mapUpstreamError(err: UpstreamError, apiKey: string | undefined): Mapped {
  const upstream = (status: number, code: string, headers?: Record<string, number>): Mapped => ({
    apiError: new ApiError(status, 'Upstream request failed.', {
      code,
      ...(headers && { headers }),
    }),
    outcome: 'upstream_error',
  });
  switch (err.kind) {
    case 'aborted':
      return {
        apiError: new ApiError(499, 'Client closed request.', { code: 'client_closed_request' }),
        outcome: 'client_aborted',
      };
    case 'timeout':
      return { apiError: upstream(504, 'upstream_timeout').apiError, outcome: 'timeout' };
    case 'network':
      return upstream(502, 'upstream_error');
    case 'http':
      break;
  }
  switch (err.status) {
    case 400:
    case 422: {
      const message = err.upstreamMessage
        ? sanitizeUpstreamText(err.upstreamMessage, apiKey)
        : GENERIC_REJECTION;
      return {
        apiError: new ApiError(400, message || GENERIC_REJECTION, {
          code: 'upstream_invalid_request',
          expose: true,
        }),
        outcome: 'upstream_error',
      };
    }
    case 401:
    case 403:
      return upstream(502, 'upstream_auth_error');
    case 404:
      return upstream(502, 'upstream_model_not_found');
    case 429:
      return upstream(
        503,
        'upstream_rate_limited',
        err.retryAfter === undefined ? undefined : { 'retry-after': err.retryAfter },
      );
    default:
      return upstream(502, 'upstream_error');
  }
}

export function allProvidersUnavailable(): ApiError {
  return new ApiError(503, 'All providers for this request are temporarily unavailable.', {
    code: 'all_providers_unavailable',
    expose: true,
    headers: { 'retry-after': 1 },
  });
}

export function firstIssue(error: z.ZodError): ApiError {
  const issue = error.issues[0];
  const param = issue && issue.path.length > 0 ? issue.path.join('.') : null;
  const message = issue ? `${param ? `${param}: ` : ''}${issue.message}` : 'Invalid request.';
  return new ApiError(400, message, { code: 'invalid_request_body', param });
}

export function logUpstreamFailure(
  log: FastifyBaseLogger,
  provider: string,
  err: UpstreamError,
): void {
  // Metadata only: upstream text (even sanitized) never goes to the logs.
  const meta = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : sanitizeUpstreamText(value, undefined, 100);
  log.warn(
    {
      provider,
      upstream_kind: err.kind,
      upstream_status: err.status,
      upstream_type: meta(err.upstreamType),
      upstream_code: meta(err.upstreamCode),
      upstream_message_length: err.upstreamMessage?.length,
    },
    'upstream request failed',
  );
}
