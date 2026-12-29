/**
 * Input guardrails for chat requests: mask PII/secrets with reversible placeholders, then score
 * the prompt for injection. Pure; the route decides what to do with the result.
 *
 * Masking runs first so the provider (and any cache entry derived from the masked text) never
 * sees the raw values; the injection score is computed on the raw text because masking cannot
 * hide an attack phrase. Only the score and rule ids are ever logged, never prompt text.
 */
import { createSession, maskMessages } from '@gatekeeper/pii-scrub';
import type { PiiSession } from '@gatekeeper/pii-scrub';
import { scoreInjection } from './injection.ts';
import type { InjectionScore } from './injection.ts';

export interface InputGuardrailOptions {
  piiMasking: boolean;
  injectionThreshold: number;
  injectionAction: 'block' | 'log';
}

export interface InputGuardrailResult {
  /** Holds the placeholders issued for this request (empty when nothing was masked). */
  session: PiiSession;
  /** True when the prompt contains PII, whether or not masking is on (drives the cache policy). */
  piiDetected: boolean;
  /** The messages to send upstream: masked when PII masking is on, otherwise the input. */
  messages: Record<string, unknown>[];
  injection: InjectionScore;
  /** True only when the score reached the threshold AND the action is `block`. */
  blocked: boolean;
}

export function applyInputGuardrails(
  messages: Record<string, unknown>[],
  options: InputGuardrailOptions,
): InputGuardrailResult {
  // Detection always runs; with masking off its placeholders are discarded and nothing is restored.
  const probe = createSession();
  const masked = maskMessages(messages, probe);
  const injection = scoreInjection(messages);
  return {
    session: options.piiMasking ? probe : createSession(),
    piiDetected: !probe.isEmpty,
    messages: options.piiMasking ? masked : messages,
    injection,
    blocked: options.injectionAction === 'block' && injection.score >= options.injectionThreshold,
  };
}
