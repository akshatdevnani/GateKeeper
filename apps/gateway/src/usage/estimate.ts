/**
 * Token estimation for requests where the provider reported no usage (client abort mid-stream,
 * a stream that failed or ended without a usage chunk).
 *
 * It is `ceil(chars / 4)`, the usual rule of thumb for English text. Expect roughly +-20%; code,
 * non-Latin scripts and reasoning text can drift further. There is deliberately no tokenizer:
 * a tokenizer library is only exact for one model family, costs CPU on the request path, and
 * the result is still labelled `usage_estimated` (ADR-025).
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function charsToTokens(chars: number): number {
  return chars > 0 ? Math.ceil(chars / 4) : 0;
}

function toolCallArgChars(toolCalls: unknown): number {
  if (!Array.isArray(toolCalls)) return 0;
  let chars = 0;
  for (const call of toolCalls as unknown[]) {
    const fn = isRecord(call) ? call['function'] : undefined;
    const args = isRecord(fn) ? fn['arguments'] : undefined;
    if (typeof args === 'string') chars += args.length;
  }
  return chars;
}

/** Characters of prompt text: string content, text parts of array content, tool-call arguments. */
export function requestChars(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let chars = 0;
  for (const message of messages as unknown[]) {
    if (!isRecord(message)) continue;
    const content = message['content'];
    if (typeof content === 'string') {
      chars += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content as unknown[]) {
        if (isRecord(part) && typeof part['text'] === 'string') chars += part['text'].length;
      }
    }
    chars += toolCallArgChars(message['tool_calls']);
  }
  return chars;
}

export function estimateInputTokens(messages: unknown): number {
  return charsToTokens(requestChars(messages));
}

/** Conservative input-token charge per `image_url` part (real cost varies by model and detail). */
export const IMAGE_TOKENS_ESTIMATE = 1600;

/** Image tokens for budget reservation only; usage estimates after an abort stay text-only. */
export function estimateImageTokens(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let images = 0;
  for (const message of messages as unknown[]) {
    const content = isRecord(message) ? message['content'] : undefined;
    if (!Array.isArray(content)) continue;
    for (const part of content as unknown[]) {
      if (isRecord(part) && part['type'] === 'image_url') images++;
    }
  }
  return images * IMAGE_TOKENS_ESTIMATE;
}

/** Characters of generated text in one parsed stream chunk (first choice delta). */
export function deltaChars(chunk: Record<string, unknown>): number {
  const choices = chunk['choices'];
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const delta = isRecord(first) ? first['delta'] : undefined;
  if (!isRecord(delta)) return 0;
  let chars = 0;
  for (const field of ['content', 'reasoning', 'reasoning_content'] as const) {
    const value = delta[field];
    if (typeof value === 'string') chars += value.length;
  }
  return chars + toolCallArgChars(delta['tool_calls']);
}
