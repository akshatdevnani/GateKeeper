/**
 * Per-request behaviour control. Tests (and the chaos/k6 runs later) steer the mock with
 * `x-mock-*` headers so one running instance can simulate latency, errors, hangs and dropped
 * connections per request. Env values are instance-wide defaults; headers always win.
 * Kept pure (no I/O) so it is trivially unit-testable.
 */
import type { IncomingHttpHeaders } from 'node:http';

/** Largest delay Node's setTimeout accepts; above it the timer silently becomes 1 ms. */
export const MAX_DELAY_MS = 2_147_483_647;
/** Upper bound for x-mock-chunks so one request can't make the mock allocate unbounded work. */
export const MAX_CHUNKS = 10_000;

export const ALLOWED_STATUSES = [400, 401, 429, 500, 502, 503] as const;

export interface Behaviour {
  latencyMs: number;
  chunkDelayMs: number;
  /** Number of reply words to generate; undefined = default echo text. */
  chunks: number | undefined;
  /** Forced error status; undefined = respond normally. */
  status: number | undefined;
  retryAfterSeconds: number | undefined;
  hang: boolean;
  failAfterChunks: number | undefined;
  omitUsage: boolean;
}

export interface BehaviourDefaults {
  latencyMs: number;
  chunkDelayMs: number;
  status?: number | undefined;
}

/** Thrown for a malformed x-mock-* header; the server maps it to a 400 naming the header. */
export class BehaviourError extends Error {
  readonly header: string;
  constructor(header: string, detail: string) {
    super(`Invalid ${header} header: ${detail}`);
    this.name = 'BehaviourError';
    this.header = header;
  }
}

function raw(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  const value = Array.isArray(v) ? v[0] : v;
  return value === undefined ? undefined : value.trim();
}

function intHeader(
  headers: IncomingHttpHeaders,
  name: string,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const value = raw(headers, name);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    throw new BehaviourError(name, `expected an integer ${range}, got "${value}"`);
  }
  return Number(value);
}

function boolHeader(headers: IncomingHttpHeaders, name: string): boolean | undefined {
  const value = raw(headers, name);
  if (value === undefined) return undefined;
  const lower = value.toLowerCase();
  if (lower === '1' || lower === 'true') return true;
  if (lower === '0' || lower === 'false') return false;
  throw new BehaviourError(name, `expected "1", "true", "0" or "false", got "${value}"`);
}

export function parseBehaviour(
  headers: IncomingHttpHeaders,
  defaults: BehaviourDefaults,
): Behaviour {
  // Node lower-cases incoming header names, which gives us case-insensitivity.
  let status = defaults.status;
  const statusValue = intHeader(headers, 'x-mock-status', 0);
  if (statusValue !== undefined) {
    if (!(ALLOWED_STATUSES as readonly number[]).includes(statusValue)) {
      throw new BehaviourError(
        'x-mock-status',
        `expected one of ${ALLOWED_STATUSES.join(', ')}, got "${statusValue}"`,
      );
    }
    status = statusValue;
  }

  return {
    latencyMs: intHeader(headers, 'x-mock-latency-ms', 0, MAX_DELAY_MS) ?? defaults.latencyMs,
    chunkDelayMs:
      intHeader(headers, 'x-mock-chunk-delay-ms', 0, MAX_DELAY_MS) ?? defaults.chunkDelayMs,
    chunks: intHeader(headers, 'x-mock-chunks', 1, MAX_CHUNKS),
    status,
    retryAfterSeconds: intHeader(headers, 'x-mock-retry-after', 0),
    hang: boolHeader(headers, 'x-mock-hang') ?? false,
    failAfterChunks: intHeader(headers, 'x-mock-fail-after-chunks', 0),
    omitUsage: boolHeader(headers, 'x-mock-omit-usage') ?? false,
  };
}
