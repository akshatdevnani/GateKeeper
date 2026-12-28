import { ConfigError, loadDatabaseConfig } from '../config.ts';
import type { DatabaseConfig } from '../config.ts';
import { DomainError } from '../db/repo.ts';
import { MigrationError } from '../db/migrate.ts';

/** Wrong flags or arguments; exits 2 instead of 1. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * Converts a decimal USD string to integer micro-dollars by string parsing, never by float
 * multiplication (0.1 * 1e6 is not exactly 100000 in binary floating point).
 */
export function usdToMicros(input: string): number {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!match?.[1]) {
    throw new UsageError(`Invalid USD amount "${input}": use a plain decimal such as 5 or 0.25`);
  }
  const fraction = match[2] ?? '';
  if (fraction.length > 6) {
    throw new UsageError(`Invalid USD amount "${input}": at most 6 decimal places`);
  }
  const micros = BigInt(match[1]) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UsageError(`Invalid USD amount "${input}": too large`);
  }
  return Number(micros);
}

const MAX_INT4 = 2_147_483_647;

export function formatMicros(micros: number): string {
  const whole = Math.floor(micros / 1_000_000);
  const frac = String(micros % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return `$${whole}${frac ? `.${frac}` : ''}`;
}

export function parsePositiveInt(name: string, value: string | undefined): number {
  if (
    value === undefined ||
    !/^\d{1,10}$/.test(value) ||
    Number(value) < 1 ||
    Number(value) > MAX_INT4
  ) {
    throw new UsageError(`--${name} must be an integer between 1 and ${MAX_INT4}`);
  }
  return Number(value);
}

export function requireString(name: string, value: string | undefined): string {
  if (!value) throw new UsageError(`--${name} is required`);
  return value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requireUuid(name: string, value: string | undefined): string {
  const v = requireString(name, value);
  if (!UUID.test(v)) throw new UsageError(`--${name} must be a UUID`);
  return v;
}

export function loadCliDatabaseConfig(): DatabaseConfig {
  return loadDatabaseConfig(process.env);
}

/** Runs a CLI body. Exit codes: 0 ok, 1 error, 2 usage error. Expected errors print no stack. */
export async function runCli(body: () => Promise<void>): Promise<never> {
  try {
    await body();
    process.exit(0);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`Error: ${err.message}\nRun with --help for usage.`);
      process.exit(2);
    }
    if (err instanceof ConfigError || err instanceof DomainError || err instanceof MigrationError) {
      console.error(err.message);
      process.exit(1);
    }
    const code = (err as { code?: unknown }).code;
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') {
      console.error(
        `Cannot reach Postgres (${String(code)}). Is it running? Try: docker compose up -d`,
      );
      process.exit(1);
    }
    console.error(err);
    process.exit(1);
  }
}
