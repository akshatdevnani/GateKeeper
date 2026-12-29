/**
 * Pure OpenAI <-> Anthropic Messages translation, with no I/O: request mapping, non-stream
 * response mapping and a stateful translator for the typed Anthropic SSE events.
 *
 * Translation happens at the adapter boundary (ADR-029) so the gateway pipeline only ever sees
 * OpenAI-format bodies. Everything here is deterministic given its inputs (clock injected),
 * which keeps the edge cases unit-testable without a server.
 *
 * Request parameters with no Anthropic equivalent are dropped on purpose (see
 * `DROPPED_OPENAI_PARAMS`); the README documents the list.
 */

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Anthropic requires `max_tokens`; the gateway always sets one, this is only a safety net. */
export const FALLBACK_MAX_TOKENS = 1024;

/** OpenAI request fields that are silently dropped because Anthropic has no equivalent. */
export const DROPPED_OPENAI_PARAMS = [
  'logprobs',
  'top_logprobs',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'seed',
  'response_format',
  'n',
  'functions',
  'function_call',
  'modalities',
  'audio',
  'store',
  'prediction',
  'service_tier',
] as const;

/** The request cannot be expressed in the Anthropic format; surfaces as a local HTTP 400. */
export class RequestTranslationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestTranslationError';
  }
}

export interface AnthropicRequest {
  model: unknown;
  max_tokens: number;
  messages: AnthropicTurn[];
  stream: boolean;
  system?: string;
  tools?: Json[];
  tool_choice?: Json;
  stop_sequences?: string[];
  temperature?: number;
  top_p?: number;
  metadata?: { user_id: string };
}

export interface AnthropicTurn {
  role: 'user' | 'assistant';
  content: Json[];
}

function textOf(content: unknown, where: string): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (isObj(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
        throw new RequestTranslationError(`Unsupported content part in ${where}`);
      })
      .join('');
  }
  throw new RequestTranslationError(`Invalid content in ${where}`);
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;

function imageBlock(url: string): Json {
  const data = DATA_URL.exec(url);
  if (data) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: data[1], data: data[2] },
    };
  }
  if (/^https?:\/\//i.test(url)) return { type: 'image', source: { type: 'url', url } };
  throw new RequestTranslationError('image_url must be a base64 data: URL or an http(s) URL');
}

function userBlocks(content: unknown): Json[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }];
  if (!Array.isArray(content)) throw new RequestTranslationError('Invalid content in user message');
  const blocks: Json[] = [];
  for (const part of content) {
    if (isObj(part) && part.type === 'text' && typeof part.text === 'string') {
      if (part.text !== '') blocks.push({ type: 'text', text: part.text });
    } else if (isObj(part) && part.type === 'image_url') {
      const image = part.image_url;
      const url = typeof image === 'string' ? image : isObj(image) ? image.url : undefined;
      if (typeof url !== 'string') throw new RequestTranslationError('image_url.url is required');
      blocks.push(imageBlock(url));
    } else {
      throw new RequestTranslationError('Unsupported content part in user message');
    }
  }
  return blocks;
}

function parseToolArguments(raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'string')
    throw new RequestTranslationError('Tool call arguments must be a string');
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObj(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new RequestTranslationError('Tool call arguments are not a valid JSON object');
  }
}

function mapToolChoice(choice: unknown, parallel: unknown, hasTools: boolean): Json | undefined {
  if (!hasTools) return undefined;
  const disable = parallel === false;
  let mapped: Json | undefined;
  if (choice === undefined || choice === null || choice === 'auto') {
    mapped = disable || choice === 'auto' ? { type: 'auto' } : undefined;
  } else if (choice === 'none') {
    return { type: 'none' };
  } else if (choice === 'required') {
    mapped = { type: 'any' };
  } else if (isObj(choice) && isObj(choice.function) && typeof choice.function.name === 'string') {
    mapped = { type: 'tool', name: choice.function.name };
  } else {
    throw new RequestTranslationError('Unsupported tool_choice');
  }
  if (mapped && disable) mapped.disable_parallel_tool_use = true;
  return mapped;
}

/** Maps an OpenAI chat-completions body to an Anthropic Messages request. Throws on invalid input. */
export function toAnthropicRequest(body: unknown, stream: boolean): AnthropicRequest {
  if (!isObj(body)) throw new RequestTranslationError('Request body must be an object');
  if (!Array.isArray(body.messages)) throw new RequestTranslationError('messages must be an array');

  const system: string[] = [];
  const turns: AnthropicTurn[] = [];
  const push = (role: AnthropicTurn['role'], blocks: Json[]): void => {
    if (blocks.length === 0) return;
    const last = turns.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else turns.push({ role, content: [...blocks] });
  };

  for (const message of body.messages) {
    if (!isObj(message)) throw new RequestTranslationError('Each message must be an object');
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(message.content, 'system message');
        if (text !== '') system.push(text);
        break;
      }
      case 'user':
        push('user', userBlocks(message.content));
        break;
      case 'assistant': {
        const blocks: Json[] = [];
        const text = textOf(message.content, 'assistant message');
        if (text !== '') blocks.push({ type: 'text', text });
        if (message.tool_calls !== undefined) {
          if (!Array.isArray(message.tool_calls)) {
            throw new RequestTranslationError('tool_calls must be an array');
          }
          for (const call of message.tool_calls) {
            if (!isObj(call) || !isObj(call.function) || typeof call.id !== 'string') {
              throw new RequestTranslationError('Invalid tool call in assistant message');
            }
            blocks.push({
              type: 'tool_use',
              id: call.id,
              name: String(call.function.name),
              input: parseToolArguments(call.function.arguments),
            });
          }
        }
        push('assistant', blocks);
        break;
      }
      case 'tool': {
        if (typeof message.tool_call_id !== 'string') {
          throw new RequestTranslationError('tool message requires tool_call_id');
        }
        push('user', [
          {
            type: 'tool_result',
            tool_use_id: message.tool_call_id,
            content: textOf(message.content, 'tool message'),
          },
        ]);
        break;
      }
      default:
        throw new RequestTranslationError(`Unsupported message role: ${String(message.role)}`);
    }
  }

  // Anthropic wants tool_result blocks first within a user turn (stable partition).
  for (const turn of turns) {
    if (turn.role !== 'user') continue;
    turn.content = [
      ...turn.content.filter((b) => b.type === 'tool_result'),
      ...turn.content.filter((b) => b.type !== 'tool_result'),
    ];
  }

  const maxTokens = [body.max_completion_tokens, body.max_tokens].find(
    (v): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0,
  );

  const request: AnthropicRequest = {
    model: body.model,
    max_tokens: maxTokens ?? FALLBACK_MAX_TOKENS,
    messages: turns,
    stream,
  };
  if (system.length > 0) request.system = system.join('\n\n');

  let hasTools = false;
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    request.tools = body.tools.map((tool) => {
      if (!isObj(tool) || tool.type !== 'function' || !isObj(tool.function)) {
        throw new RequestTranslationError('Only function tools are supported');
      }
      const fn = tool.function;
      return {
        name: fn.name,
        ...(typeof fn.description === 'string' && { description: fn.description }),
        input_schema: isObj(fn.parameters) ? fn.parameters : { type: 'object' },
      };
    });
    hasTools = true;
  }
  const toolChoice = mapToolChoice(body.tool_choice, body.parallel_tool_calls, hasTools);
  if (toolChoice) request.tool_choice = toolChoice;

  const stop = typeof body.stop === 'string' ? [body.stop] : body.stop;
  if (Array.isArray(stop)) {
    const sequences = stop.filter((s): s is string => typeof s === 'string' && s !== '');
    if (sequences.length > 0) request.stop_sequences = sequences;
  }
  if (typeof body.temperature === 'number') {
    request.temperature = Math.min(1, Math.max(0, body.temperature));
  }
  if (typeof body.top_p === 'number') request.top_p = body.top_p;
  if (typeof body.user === 'string' && body.user !== '') request.metadata = { user_id: body.user };
  return request;
}

export function mapStopReason(reason: unknown): string {
  switch (reason) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop'; // end_turn, stop_sequence, pause_turn, unknown
  }
}

interface UsageParts {
  input: number;
  cacheRead: number;
  cacheCreate: number;
  output: number;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function readUsage(usage: unknown, into: UsageParts): void {
  if (!isObj(usage)) return;
  into.input = num(usage.input_tokens) ?? into.input;
  into.cacheRead = num(usage.cache_read_input_tokens) ?? into.cacheRead;
  into.cacheCreate = num(usage.cache_creation_input_tokens) ?? into.cacheCreate;
  into.output = num(usage.output_tokens) ?? into.output;
}

function openAIUsage(u: UsageParts): Json {
  const prompt = u.input + u.cacheRead + u.cacheCreate;
  return {
    prompt_tokens: prompt,
    completion_tokens: u.output,
    total_tokens: prompt + u.output,
    prompt_tokens_details: { cached_tokens: u.cacheRead },
  };
}

/** Maps a non-stream Anthropic message to an OpenAI `chat.completion`. Undefined if malformed. */
export function toOpenAIResponse(message: unknown, nowSeconds: number): Json | undefined {
  if (!isObj(message) || message.type !== 'message' || !Array.isArray(message.content)) {
    return undefined;
  }
  let text = '';
  let hasText = false;
  const toolCalls: Json[] = [];
  for (const block of message.content) {
    if (!isObj(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      text += block.text;
      hasText = true;
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  const usage: UsageParts = { input: 0, cacheRead: 0, cacheCreate: 0, output: 0 };
  readUsage(message.usage, usage);
  return {
    id: `chatcmpl-${String(message.id)}`,
    object: 'chat.completion',
    created: nowSeconds,
    model: message.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: hasText ? text : null,
          ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
        },
        finish_reason: mapStopReason(message.stop_reason),
      },
    ],
    usage: openAIUsage(usage),
  };
}

const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

export interface StreamTranslatorOptions {
  /** The client asked for `stream_options.include_usage`. */
  includeUsage: boolean;
  nowSeconds: number;
}

/**
 * Stateful translator for one Anthropic SSE stream. Feed it each event's `data` JSON; it returns
 * the OpenAI SSE frames to emit. Every chunk shares one id/created/model.
 */
export class StreamTranslator {
  readonly #includeUsage: boolean;
  readonly #created: number;
  #id = 'chatcmpl-unknown';
  #model: unknown = '';
  readonly #toolIndexByBlock = new Map<number, number>();
  /** Tool blocks whose arguments have not been streamed yet, with the block's initial `input`. */
  readonly #pendingToolInput = new Map<number, unknown>();
  #nextTool = 0;
  readonly #usage: UsageParts = { input: 0, cacheRead: 0, cacheCreate: 0, output: 0 };
  #ended = false;

  constructor(options: StreamTranslatorOptions) {
    this.#includeUsage = options.includeUsage;
    this.#created = options.nowSeconds;
  }

  /** True once message_stop or an error event has been translated; nothing more is emitted. */
  get ended(): boolean {
    return this.#ended;
  }

  #chunk(delta: Json, finishReason: string | null = null): string {
    return frame({
      id: this.#id,
      object: 'chat.completion.chunk',
      created: this.#created,
      model: this.#model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(this.#includeUsage && { usage: null }),
    });
  }

  /** Ends the stream with an OpenAI-shaped error event (no `[DONE]`). */
  #fail(code: string, message: string): string[] {
    this.#ended = true;
    return [frame({ error: { message, type: 'api_error', code } })];
  }

  push(data: string): string[] {
    if (this.#ended) return [];
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return this.#fail('upstream_bad_event', 'Upstream sent an invalid stream event');
    }
    if (!isObj(event)) {
      return this.#fail('upstream_bad_event', 'Upstream sent an invalid stream event');
    }

    switch (event.type) {
      case 'message_start': {
        const message = isObj(event.message) ? event.message : {};
        if (typeof message.id === 'string') this.#id = `chatcmpl-${message.id}`;
        this.#model = message.model ?? this.#model;
        readUsage(message.usage, this.#usage);
        return [this.#chunk({ role: 'assistant', content: '' })];
      }
      case 'content_block_start': {
        const block = isObj(event.content_block) ? event.content_block : {};
        if (block.type === 'tool_use' && typeof event.index === 'number') {
          const k = this.#nextTool++;
          this.#toolIndexByBlock.set(event.index, k);
          this.#pendingToolInput.set(event.index, block.input);
          return [
            this.#chunk({
              tool_calls: [
                {
                  index: k,
                  id: block.id,
                  type: 'function',
                  function: { name: block.name, arguments: '' },
                },
              ],
            }),
          ];
        }
        if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
          return [this.#chunk({ content: block.text })];
        }
        return [];
      }
      case 'content_block_delta': {
        const delta = isObj(event.delta) ? event.delta : {};
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
          return [this.#chunk({ content: delta.text })];
        }
        if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const k =
            typeof event.index === 'number' ? this.#toolIndexByBlock.get(event.index) : undefined;
          if (k === undefined || delta.partial_json === '') return [];
          this.#pendingToolInput.delete(event.index as number);
          return [
            this.#chunk({
              tool_calls: [{ index: k, function: { arguments: delta.partial_json } }],
            }),
          ];
        }
        return []; // thinking_delta, signature_delta, citations...
      }
      case 'content_block_stop': {
        const index = event.index;
        if (typeof index !== 'number' || !this.#pendingToolInput.has(index)) return [];
        // No argument bytes were streamed: send the block's own input so it is not lost.
        const k = this.#toolIndexByBlock.get(index);
        const initial = this.#pendingToolInput.get(index);
        this.#pendingToolInput.delete(index);
        if (k === undefined) return [];
        return [
          this.#chunk({
            tool_calls: [{ index: k, function: { arguments: JSON.stringify(initial ?? {}) } }],
          }),
        ];
      }
      case 'message_delta': {
        readUsage(event.usage, this.#usage);
        const delta = isObj(event.delta) ? event.delta : {};
        if (delta.stop_reason === undefined || delta.stop_reason === null) return [];
        return [this.#chunk({}, mapStopReason(delta.stop_reason))];
      }
      case 'message_stop': {
        this.#ended = true;
        const out: string[] = [];
        if (this.#includeUsage) {
          out.push(
            frame({
              id: this.#id,
              object: 'chat.completion.chunk',
              created: this.#created,
              model: this.#model,
              choices: [],
              usage: openAIUsage(this.#usage),
            }),
          );
        }
        out.push('data: [DONE]\n\n');
        return out;
      }
      case 'error': {
        this.#ended = true;
        const err = isObj(event.error) ? event.error : {};
        const type = typeof err.type === 'string' ? err.type : 'api_error';
        return [
          frame({
            error: {
              message: typeof err.message === 'string' ? err.message : 'Upstream stream error',
              type,
              code: type,
            },
          }),
        ];
      }
      default:
        return []; // ping and unknown future events
    }
  }

  /** The upstream closed without message_stop: tell the client instead of ending silently. */
  truncated(): string[] {
    if (this.#ended) return [];
    return this.#fail('upstream_stream_truncated', 'Upstream stream ended unexpectedly');
  }
}
