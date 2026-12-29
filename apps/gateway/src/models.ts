/**
 * Static model metadata: the price/quality tier and the capabilities of each known model. The
 * router uses it to decide which models are same-tier substitutes and which can serve a request
 * that needs tools, JSON output or images. It is a code table, keyed by public id pattern
 * (`<provider>/<upstream model>`), because providers do not publish this in a uniform way.
 * Unknown models get the conservative default: small tier, no capabilities, so they are never
 * picked as a fallback for a request that needs one (the requested model itself is never filtered).
 */
import type { Tier } from './plans.ts';

export interface Capabilities {
  readonly tools: boolean;
  readonly json: boolean;
  readonly vision: boolean;
}

export interface ModelMeta {
  readonly tier: Tier;
  readonly capabilities: Capabilities;
}

const caps = (tools: boolean, json: boolean, vision: boolean): Capabilities => ({
  tools,
  json,
  vision,
});

export const UNKNOWN_MODEL_META: ModelMeta = {
  tier: 'small',
  capabilities: caps(false, false, false),
};

// Anthropic: json is false because the adapter drops response_format (schema validation is Week 3).
const KNOWN: readonly { pattern: RegExp; meta: ModelMeta }[] = [
  {
    pattern: /^mockb?\/mock-small$/,
    meta: { tier: 'small', capabilities: caps(true, true, false) },
  },
  {
    pattern: /^mockb?\/mock-large$/,
    meta: { tier: 'large', capabilities: caps(true, true, true) },
  },
  {
    pattern: /^groq\/openai\/gpt-oss-20b$/,
    meta: { tier: 'small', capabilities: caps(true, true, false) },
  },
  {
    pattern: /^groq\/openai\/gpt-oss-120b$/,
    meta: { tier: 'large', capabilities: caps(true, true, false) },
  },
  {
    pattern: /^gemini\/gemini-3\.1-flash-lite$/,
    meta: { tier: 'small', capabilities: caps(true, true, true) },
  },
  {
    pattern: /^gemini\/gemini-3\.8-flash$/,
    meta: { tier: 'large', capabilities: caps(true, true, true) },
  },
  {
    pattern: /^anthropic\/claude-haiku-5-5$/,
    meta: { tier: 'small', capabilities: caps(true, false, true) },
  },
  {
    pattern: /^anthropic\/claude-sonnet-5-6$/,
    meta: { tier: 'large', capabilities: caps(true, false, true) },
  },
];

export function modelMeta(publicId: string): ModelMeta {
  return KNOWN.find((k) => k.pattern.test(publicId))?.meta ?? UNKNOWN_MODEL_META;
}
