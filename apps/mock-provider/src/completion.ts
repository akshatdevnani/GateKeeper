/**
 * Pure builders for the fake completion payloads. The content is deterministic (derived from the
 * prompt) and the token maths is fake-but-stable, so gateway tests can assert exact usage,
 * cost and chunk counts without ever calling a real model.
 */

export type MessageContent = string | { type: string; text?: string | undefined }[] | null;

export interface MockMessage {
  role: string;
  /** Absent on assistant messages that only carry tool_calls. */
  content?: MessageContent | undefined;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface CompletionParams {
  id: string;
  created: number;
  model: string;
  messages: MockMessage[];
  /** max_tokens / max_completion_tokens from the request. */
  maxTokens?: number | undefined;
  /** x-mock-chunks override: number of generated words. */
  chunks?: number | undefined;
  /** Non-stream: omit `usage`. Stream: never send the usage chunk. */
  omitUsage?: boolean | undefined;
  /** Stream only: stream_options.include_usage. */
  includeUsage?: boolean | undefined;
  /** Stream only: a fault stream never emits the finish_reason or usage frames. */
  omitTerminal?: boolean | undefined;
}

export type FinishReason = 'stop' | 'length';

const WORD_LIST = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'];
const ECHO_WORDS = 12;

/** Flattens string / content-parts / null into plain text. */
export function messageText(content: MessageContent | undefined): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join(' ');
}

function words(text: string): string[] {
  return text.split(/\s+/).filter((w) => w.length > 0);
}

/**
 * Decides the reply words and finish reason. One word = one completion token = one stream chunk,
 * which makes "how many tokens did this cost" trivially predictable in tests.
 */
export function buildReply(params: CompletionParams): {
  words: string[];
  finishReason: FinishReason;
} {
  let reply: string[];
  if (params.chunks !== undefined) {
    // Apply max_tokens before allocating so a huge chunk count never builds a huge array.
    const length = Math.min(params.chunks, params.maxTokens ?? params.chunks);
    reply = Array.from({ length }, (_, i) => WORD_LIST[i % WORD_LIST.length] as string);
    return {
      words: reply,
      finishReason:
        params.maxTokens !== undefined && params.chunks > params.maxTokens ? 'length' : 'stop',
    };
  } else {
    const lastUser = [...params.messages].reverse().find((m) => m.role === 'user');
    const prompt = words(lastUser ? messageText(lastUser.content) : '').slice(0, ECHO_WORDS);
    reply = ['Mock', 'reply', 'to:', ...(prompt.length > 0 ? prompt : ['(empty)'])];
  }
  if (params.maxTokens !== undefined && reply.length > params.maxTokens) {
    return { words: reply.slice(0, params.maxTokens), finishReason: 'length' };
  }
  return { words: reply, finishReason: 'stop' };
}

/** prompt_tokens = ceil(chars / 4), min 1 — the classic rough rule of thumb. */
export function computeUsage(messages: MockMessage[], completionTokens: number): Usage {
  const chars = messages.reduce((sum, m) => sum + messageText(m.content).length, 0);
  const promptTokens = Math.max(1, Math.ceil(chars / 4));
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

export function buildCompletion(params: CompletionParams): Record<string, unknown> {
  const { words: replyWords, finishReason } = buildReply(params);
  const body: Record<string, unknown> = {
    id: params.id,
    object: 'chat.completion',
    created: params.created,
    model: params.model,
    system_fingerprint: 'mock',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: replyWords.join(' '), refusal: null },
        logprobs: null,
        finish_reason: finishReason,
      },
    ],
  };
  if (!params.omitUsage) body['usage'] = computeUsage(params.messages, replyWords.length);
  return body;
}

/**
 * Ordered stream chunks (excluding the final `[DONE]` sentinel, which is not JSON).
 * Mirrors OpenAI: with include_usage every normal chunk carries `usage: null` and one extra
 * last chunk has `choices: []` plus the real usage.
 */
export function* buildStreamChunks(params: CompletionParams): Generator<Record<string, unknown>> {
  const { words: replyWords, finishReason } = buildReply(params);
  const withUsage = params.includeUsage === true && params.omitUsage !== true;

  const chunk = (
    delta: Record<string, unknown>,
    finish: FinishReason | null,
  ): Record<string, unknown> => ({
    id: params.id,
    object: 'chat.completion.chunk',
    created: params.created,
    model: params.model,
    system_fingerprint: 'mock',
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
    ...(withUsage ? { usage: null } : {}),
  });

  yield chunk({ role: 'assistant', content: '' }, null);
  for (const [i, w] of replyWords.entries()) {
    // Leading space on later words so concatenated deltas reproduce the text exactly.
    yield chunk({ content: i === 0 ? w : ` ${w}` }, null);
  }
  if (params.omitTerminal === true) return;
  yield chunk({}, finishReason);
  if (withUsage) {
    yield {
      id: params.id,
      object: 'chat.completion.chunk',
      created: params.created,
      model: params.model,
      system_fingerprint: 'mock',
      choices: [],
      usage: computeUsage(params.messages, replyWords.length),
    };
  }
}
