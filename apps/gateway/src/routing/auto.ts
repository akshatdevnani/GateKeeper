/**
 * `gk/auto` complexity heuristic (ADR-042): a pure, allocation-light score in 0..1 saying whether
 * a prompt needs the large tier. Signals are additive, clamped to 1, and the threshold is a
 * documented constant. It deliberately avoids an LLM classifier: that would add cost and a
 * network hop to every request just to choose a model.
 *
 *   signal               weight  fires when
 *   long_prompt          0.35    last user message > 1500 chars (0.15 above 600)
 *   code                 0.30    code fence, or several code-like lines in the last user message
 *   reasoning_keywords   0.35    one keyword (prove, step by step, analyse, compare, design, debug,
 *                        0.50    optimise, trade-off, why, ...); two or more distinct keywords
 *   multi_question       0.15    two or more `?` in the last user message
 *   long_conversation    0.15    more than 6 messages
 *   needs_tools          0.20    the request carries tools
 *   needs_json           0.10    the request asks for JSON output
 *
 * A single weak signal stays below the threshold on purpose (a long pasted paragraph that asks
 * for a one-line summary is still cheap work); two signals together reach it.
 */
import type { Tier } from '../plans.ts';

export const AUTO_THRESHOLD = 0.5;

export interface AutoNeeds {
  readonly tools: boolean;
  readonly json: boolean;
}

export interface Complexity {
  /** 0..1, two decimals. */
  readonly score: number;
  readonly tier: Tier;
  readonly reasons: string[];
}

const LONG_CHARS = 1500;
const MEDIUM_CHARS = 600;
const LONG_CONVERSATION = 6;
// Keep the scan bounded: only the head of a huge prompt is examined for text signals.
const SCAN_CHARS = 20_000;

const KEYWORDS = [
  /\bprove\b/,
  /\bproof\b/,
  /\bstep[- ]by[- ]step\b/,
  /\banaly[sz]e\b/,
  /\banalysis\b/,
  /\bcompare\b/,
  /\bdesign\b/,
  /\bdebug\b/,
  /\boptimi[sz]e\b/,
  /\btrade-?offs?\b/,
  /\bwhy\b/,
  /\bderive\b/,
  /\bevaluate\b/,
  /\barchitecture\b/,
  /\brefactor\b/,
];

const CODE_LINE =
  /(^\s*(function|class|def|import|const|let|var|public|private|return)\b)|[{};]\s*$|=>/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content as unknown[]) {
    if (isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string') {
      out += `${part['text']}\n`;
    }
  }
  return out;
}

/** The text of the last user message ('' when there is none). */
export function lastUserText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isRecord(message) && message['role'] === 'user') return textOf(message['content']);
  }
  return '';
}

function looksLikeCode(text: string): boolean {
  if (text.includes('```')) return true;
  let hits = 0;
  for (const line of text.split('\n', 200)) {
    if (CODE_LINE.test(line) && ++hits >= 3) return true;
  }
  return false;
}

export function complexityOf(
  messages: readonly unknown[],
  needs: AutoNeeds = { tools: false, json: false },
): Complexity {
  const full = lastUserText(messages);
  const text = full.length > SCAN_CHARS ? full.slice(0, SCAN_CHARS) : full;
  const lower = text.toLowerCase();
  const reasons: string[] = [];
  let score = 0;

  if (full.length > LONG_CHARS) {
    score += 0.35;
    reasons.push('long_prompt');
  } else if (full.length > MEDIUM_CHARS) {
    score += 0.15;
    reasons.push('medium_prompt');
  }
  if (looksLikeCode(text)) {
    score += 0.3;
    reasons.push('code');
  }
  const keywords = KEYWORDS.filter((k) => k.test(lower)).length;
  if (keywords > 0) {
    score += keywords > 1 ? 0.5 : 0.35;
    reasons.push('reasoning_keywords');
  }
  let questions = 0;
  for (const ch of text) if (ch === '?' && ++questions >= 2) break;
  if (questions >= 2) {
    score += 0.15;
    reasons.push('multi_question');
  }
  if (messages.length > LONG_CONVERSATION) {
    score += 0.15;
    reasons.push('long_conversation');
  }
  if (needs.tools) {
    score += 0.2;
    reasons.push('needs_tools');
  }
  if (needs.json) {
    score += 0.1;
    reasons.push('needs_json');
  }

  const clamped = Math.min(1, Math.round(score * 100) / 100);
  return {
    score: clamped,
    tier: clamped >= AUTO_THRESHOLD ? 'large' : 'small',
    reasons,
  };
}
