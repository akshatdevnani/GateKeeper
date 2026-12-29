import { z } from 'zod';

export const CacheEntrySchema = z.object({
  v: z.literal(1),
  /** The upstream response's `model` field. */
  model: z.string(),
  content: z.string().min(1),
  finish_reason: z.literal('stop'),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
  }),
  system_fingerprint: z.string().nullable().optional(),
  provider: z.string(),
  /** The public model id that served the request. */
  public_model: z.string(),
});

export type CacheEntry = z.infer<typeof CacheEntrySchema>;

export interface EntrySource {
  provider: string;
  publicModel: string;
}

const UsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
});

const CompletionSchema = z.object({
  model: z.string(),
  system_fingerprint: z.string().nullable().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable().optional(),
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z.unknown().optional(),
          function_call: z.unknown().optional(),
          refusal: z.unknown().optional(),
        }),
      }),
    )
    .length(1),
  usage: UsageSchema,
});

function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
}

/**
 * Builds an entry from a non-stream chat completion, or returns null when the response must not
 * be cached (not exactly one choice, finish reason other than `stop`, empty content, tool calls, refusal, no usage).
 */
export function entryFromCompletion(completion: unknown, source: EntrySource): CacheEntry | null {
  const parsed = CompletionSchema.safeParse(completion);
  if (!parsed.success) return null;
  const { model, system_fingerprint, choices, usage } = parsed.data;
  const choice = choices[0];
  if (!choice || choice.finish_reason !== 'stop') return null;
  const message = choice.message;
  if (
    hasValue(message.tool_calls) ||
    hasValue(message.function_call) ||
    hasValue(message.refusal)
  ) {
    return null;
  }
  if (typeof message.content !== 'string' || message.content.length === 0) return null;
  return {
    v: 1,
    model,
    content: message.content,
    finish_reason: 'stop',
    usage,
    ...(system_fingerprint !== undefined ? { system_fingerprint } : {}),
    provider: source.provider,
    public_model: source.publicModel,
  };
}

const ChunkSchema = z.object({
  model: z.string().optional(),
  system_fingerprint: z.string().nullable().optional(),
  choices: z
    .array(
      z.object({
        index: z.number().int().optional(),
        finish_reason: z.string().nullable().optional(),
        delta: z
          .object({
            content: z.string().nullable().optional(),
            tool_calls: z.unknown().optional(),
            function_call: z.unknown().optional(),
            refusal: z.unknown().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usage: UsageSchema.nullish(),
});

export interface StreamAccumulator {
  /** Feed each parsed `chat.completion.chunk` object, in order. */
  push(chunk: unknown): void;
  /** The entry, or null when the stream is not cacheable or incomplete. */
  toEntry(source: EntrySource): CacheEntry | null;
}

/** Collects a chunk stream into the data needed for an entry. */
export function createStreamAccumulator(): StreamAccumulator {
  let model: string | undefined;
  let fingerprint: string | null | undefined;
  let content = '';
  let finishReason: string | null | undefined;
  let usage: z.infer<typeof UsageSchema> | undefined;
  let tainted = false;

  return {
    push(chunk) {
      const parsed = ChunkSchema.safeParse(chunk);
      if (!parsed.success) {
        tainted = true;
        return;
      }
      const data = parsed.data;
      if ((data.choices?.length ?? 0) > 1) tainted = true;
      model ??= data.model;
      if (data.system_fingerprint !== undefined) fingerprint = data.system_fingerprint;
      if (data.usage) usage = data.usage;
      for (const choice of data.choices ?? []) {
        if ((choice.index ?? 0) !== 0) {
          tainted = true;
          continue;
        }
        const delta = choice.delta;
        if (delta) {
          if (
            hasValue(delta.tool_calls) ||
            hasValue(delta.function_call) ||
            hasValue(delta.refusal)
          ) {
            tainted = true;
          }
          if (typeof delta.content === 'string') content += delta.content;
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    },
    toEntry(source) {
      if (tainted || model === undefined || usage === undefined) return null;
      if (finishReason !== 'stop' || content.length === 0) return null;
      return {
        v: 1,
        model,
        content,
        finish_reason: 'stop',
        usage,
        ...(fingerprint !== undefined ? { system_fingerprint: fingerprint } : {}),
        provider: source.provider,
        public_model: source.publicModel,
      };
    },
  };
}
