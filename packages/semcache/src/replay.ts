import type { CacheEntry } from './entry.ts';

export interface ReplayMeta {
  /** Completion id, e.g. `chatcmpl-…`; the gateway generates a fresh one per response. */
  id: string;
  /** Unix seconds. */
  created: number;
}

export interface ChunkMeta extends ReplayMeta {
  /** Append a final `choices: []` usage chunk (the client sent `stream_options.include_usage`). */
  includeUsage: boolean;
}

export interface ReplayUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ReplayCompletion {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  system_fingerprint?: string | null;
  choices: {
    index: 0;
    message: { role: 'assistant'; content: string; refusal: null };
    logprobs: null;
    finish_reason: 'stop';
  }[];
  usage: ReplayUsage;
}

export interface ReplayChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  system_fingerprint?: string | null;
  choices: {
    index: 0;
    delta: { role?: 'assistant'; content?: string };
    logprobs: null;
    finish_reason: 'stop' | null;
  }[];
  usage?: ReplayUsage;
}

function usageOf(entry: CacheEntry): ReplayUsage {
  const { prompt_tokens, completion_tokens } = entry.usage;
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

function fingerprintOf(entry: CacheEntry): { system_fingerprint?: string | null } {
  return entry.system_fingerprint !== undefined
    ? { system_fingerprint: entry.system_fingerprint }
    : {};
}

/** Non-stream replay: a `chat.completion` whose usage is the original token counts. */
export function toCompletion(entry: CacheEntry, meta: ReplayMeta): ReplayCompletion {
  return {
    id: meta.id,
    object: 'chat.completion',
    created: meta.created,
    model: entry.model,
    ...fingerprintOf(entry),
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: entry.content, refusal: null },
        logprobs: null,
        finish_reason: 'stop',
      },
    ],
    usage: usageOf(entry),
  };
}

/**
 * Stream replay: role chunk, one content chunk, finish chunk and, when asked, a usage chunk.
 * The caller frames them as SSE and appends `data: [DONE]`.
 */
export function toChunks(entry: CacheEntry, meta: ChunkMeta): ReplayChunk[] {
  const base = {
    id: meta.id,
    object: 'chat.completion.chunk' as const,
    created: meta.created,
    model: entry.model,
    ...fingerprintOf(entry),
  };
  const chunks: ReplayChunk[] = [
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: '' },
          logprobs: null,
          finish_reason: null,
        },
      ],
    },
    {
      ...base,
      choices: [
        { index: 0, delta: { content: entry.content }, logprobs: null, finish_reason: null },
      ],
    },
    { ...base, choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: 'stop' }] },
  ];
  if (meta.includeUsage) chunks.push({ ...base, choices: [], usage: usageOf(entry) });
  return chunks;
}
