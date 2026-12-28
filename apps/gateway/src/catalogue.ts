/**
 * The model catalogue: which providers are enabled and how a public model id such as
 * `groq/openai/gpt-oss-20b` maps to a provider client plus the upstream model name.
 */
import { OpenAICompatibleClient } from '@gatekeeper/providers';
import type { ProviderConfig } from '@gatekeeper/providers';
import type { Config } from './config.ts';

/** Fixed so `/v1/models` is stable and cacheable. */
export const MODEL_CREATED = 1_700_000_000;

// Per-provider flag: some OpenAI-compatible servers reject stream_options.
const SUPPORTS_INCLUDE_USAGE: Record<string, boolean> = {
  mock: true,
  groq: true,
  ollama: true,
};

export interface ResolvedModel {
  provider: ProviderConfig;
  client: OpenAICompatibleClient;
  upstreamModel: string;
  publicId: string;
}

export interface Catalogue {
  list(): { id: string; provider: string }[];
  resolve(publicId: string): ResolvedModel | undefined;
}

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
    const client = new OpenAICompatibleClient(provider, timeouts);
    for (const upstreamModel of provider.models) {
      const publicId = `${provider.id}/${upstreamModel}`;
      byId.set(publicId, { provider, client, upstreamModel, publicId });
    }
  }

  return {
    list: () => [...byId.values()].map((m) => ({ id: m.publicId, provider: m.provider.id })),
    resolve: (publicId) => byId.get(publicId),
  };
}
