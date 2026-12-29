/**
 * The model catalogue: which providers are enabled and how a public model id such as
 * `groq/openai/gpt-oss-20b` maps to a provider adapter plus the upstream model name. Each entry
 * also carries the routing metadata (tier, capabilities) and its kind (chat or embedding).
 * One adapter exists per provider, so every model of a provider shares its connection settings.
 */
import { AnthropicClient, OpenAICompatibleClient } from '@gatekeeper/providers';
import type { ProviderAdapter, ProviderConfig } from '@gatekeeper/providers';
import type { Config } from './config.ts';
import { modelMeta, UNKNOWN_MODEL_META } from './models.ts';
import type { Capabilities } from './models.ts';
import type { Tier } from './plans.ts';

/** Fixed so `/v1/models` is stable and cacheable. */
export const MODEL_CREATED = 1_700_000_000;

// Per-provider flag: some OpenAI-compatible servers reject stream_options. The Anthropic adapter
// honours it by emitting the usage chunk, which the gateway needs for token accounting.
const SUPPORTS_INCLUDE_USAGE: Record<string, boolean> = {
  mock: true,
  mockb: true,
  groq: true,
  gemini: true,
  ollama: true,
  anthropic: true,
};

export type ModelKind = 'chat' | 'embedding';

export interface ResolvedModel {
  provider: ProviderConfig;
  client: ProviderAdapter;
  upstreamModel: string;
  publicId: string;
  kind: ModelKind;
  tier: Tier;
  capabilities: Capabilities;
}

export interface Catalogue {
  /** Every model, chat and embedding, in config order. */
  list(): ResolvedModel[];
  resolve(publicId: string): ResolvedModel | undefined;
  chatModels(): ResolvedModel[];
}

const NO_CAPABILITIES: Capabilities = { tools: false, json: false, vision: false };

export function buildCatalogue(config: Config): Catalogue {
  const timeouts = {
    headersTimeoutMs: config.upstreamHeadersTimeoutMs,
    totalTimeoutMs: config.upstreamTotalTimeoutMs,
  };
  const byId = new Map<string, ResolvedModel>();

  for (const settings of config.providers) {
    const provider: ProviderConfig = {
      id: settings.id,
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      models: [...settings.models],
      supportsIncludeUsage: SUPPORTS_INCLUDE_USAGE[settings.id] ?? false,
    };
    const client: ProviderAdapter =
      settings.protocol === 'anthropic'
        ? new AnthropicClient(provider, {
            timeouts,
            streamIdleTimeoutMs: config.upstreamIdleTimeoutMs,
          })
        : new OpenAICompatibleClient(provider, timeouts);
    const add = (upstreamModel: string, kind: ModelKind): void => {
      const publicId = `${provider.id}/${upstreamModel}`;
      const meta = kind === 'chat' ? modelMeta(publicId) : UNKNOWN_MODEL_META;
      byId.set(publicId, {
        provider,
        client,
        upstreamModel,
        publicId,
        kind,
        tier: meta.tier,
        capabilities: kind === 'chat' ? meta.capabilities : NO_CAPABILITIES,
      });
    };
    for (const m of settings.models) add(m, 'chat');
    for (const m of settings.embeddingModels) add(m, 'embedding');
  }

  return {
    list: () => [...byId.values()],
    resolve: (publicId) => byId.get(publicId),
    chatModels: () => [...byId.values()].filter((m) => m.kind === 'chat'),
  };
}
