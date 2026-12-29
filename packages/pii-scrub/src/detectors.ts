import { luhnValid, verhoeffValid } from './validators.ts';

export type PiiType = 'SECRET' | 'CARD' | 'AADHAAR' | 'PAN' | 'EMAIL' | 'PHONE';

export interface PiiFinding {
  type: PiiType;
  /** Inclusive start offset in the scanned text. */
  start: number;
  /** Exclusive end offset. */
  end: number;
  value: string;
}

/** Detector order = overlap tie-break priority (earlier wins). */
export const PII_TYPES: readonly PiiType[] = ['SECRET', 'CARD', 'AADHAAR', 'PAN', 'EMAIL', 'PHONE'];

const PRIORITY: Readonly<Record<PiiType, number>> = {
  SECRET: 0,
  CARD: 1,
  AADHAAR: 2,
  PAN: 3,
  EMAIL: 4,
  PHONE: 5,
};

// Every pattern below is linear: no nested quantifiers, bounded repeats, and
// lookbehinds anchor candidates to token starts so a long run cannot be rescanned.

const SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_])gsk_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{22,}/g,
  /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/g,
  /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_])[sr]k_live_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9_])gk_[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
  // Body is bounded; a truncated block (no END line) is masked to the end of the text.
  /-----BEGIN (?:[A-Z]+ ){0,3}PRIVATE KEY-----[\s\S]{0,16384}?(?:-----END (?:[A-Z]+ ){0,3}PRIVATE KEY-----|$)/g,
];

const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}(?![A-Za-z0-9-])/g;

const PHONE_PATTERNS: readonly RegExp[] = [
  // E.164-like: +cc then 7-14 more digits, single separators allowed
  /(?<![\w+])\+[1-9](?:[ .-]?\d){7,14}(?!\d)/g,
  // Indian mobile, optional +91 / 0091 / 91 / 0 prefix, optional "98765 43210" grouping
  /(?<![\w.+-])(?:(?:\+91|0091|91|0)[ -]?)?[6-9]\d{4}[ -]?\d{5}(?!\d|\.\d)/g,
  // NANP: (415) 555-2671, 415-555-2671, 415.555.2671
  /(?<![\w.(-])\([2-9]\d{2}\)[ -]?\d{3}[ -]\d{4}(?!\d|\.\d)/g,
  /(?<![\w.-])[2-9]\d{2}[-. ][2-9]\d{2}[-. ]\d{4}(?![\d-]|\.\d)/g,
];

const CARD_RUN = /\d+(?:[ -]\d+)*/g;
const AADHAAR_CANDIDATE = /(?<![\w.-])[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?![\w-]|[ -]?\d|\.\d)/g;
const PAN = /(?<![A-Za-z0-9])[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z](?![A-Za-z0-9])/g;

function plausibleCardPrefix(digits: string): boolean {
  const first = digits.charCodeAt(0) - 48;
  if (first >= 3 && first <= 6) return true;
  if (first === 2) {
    const four = Number(digits.slice(0, 4));
    return four >= 2221 && four <= 2720;
  }
  return false;
}

function validCard(digits: string): boolean {
  return (
    digits.length >= 13 &&
    digits.length <= 19 &&
    plausibleCardPrefix(digits) &&
    !/^(\d)\1+$/.test(digits) &&
    luhnValid(digits)
  );
}

/**
 * Cards are found per run of digit groups joined by single spaces/dashes. From every group
 * start we test windows of whole groups totalling 13-19 digits (longest first), so a card that
 * follows another long number is still found. Each start tries at most 19 groups: linear overall.
 */
function findCards(text: string): PiiFinding[] {
  const out: PiiFinding[] = [];
  for (const seg of text.matchAll(CARD_RUN)) {
    const base = seg.index;
    const groups: { start: number; end: number }[] = [];
    for (const g of seg[0].matchAll(/\d+/g)) {
      groups.push({ start: base + g.index, end: base + g.index + g[0].length });
    }
    let s = 0;
    while (s < groups.length) {
      let found = -1;
      let digits = '';
      for (let e = s; e < groups.length; e++) {
        const g = groups[e];
        if (!g) break;
        digits += text.slice(g.start, g.end);
        if (digits.length > 19) break;
        if (validCard(digits)) found = e;
      }
      const first = groups[s];
      const last = groups[found];
      if (first && last) {
        out.push({
          type: 'CARD',
          start: first.start,
          end: last.end,
          value: text.slice(first.start, last.end),
        });
        s = found + 1;
      } else {
        s++;
      }
    }
  }
  return out;
}

function collect(
  out: PiiFinding[],
  type: PiiType,
  text: string,
  pattern: RegExp,
  accept?: (raw: string, index: number) => { start: number; end: number } | boolean,
): void {
  for (const m of text.matchAll(pattern)) {
    const raw = m[0];
    const index = m.index;
    let start = index;
    let end = index + raw.length;
    if (accept) {
      const verdict = accept(raw, index);
      if (verdict === false) continue;
      if (typeof verdict === 'object') {
        start = index + verdict.start;
        end = index + verdict.end;
      }
    }
    out.push({ type, start, end, value: text.slice(start, end) });
  }
}

/**
 * Finds every candidate span of every type, then resolves overlaps: the longer span wins,
 * ties go to SECRET > CARD > AADHAAR > PAN > EMAIL > PHONE. Result is sorted by `start`.
 */
export function detect(text: string): PiiFinding[] {
  if (text.length === 0) return [];
  const all: PiiFinding[] = [];
  for (const p of SECRET_PATTERNS) collect(all, 'SECRET', text, p);
  all.push(...findCards(text));
  collect(all, 'AADHAAR', text, AADHAAR_CANDIDATE, (raw) => verhoeffValid(raw.replace(/\D/g, '')));
  collect(all, 'PAN', text, PAN);
  collect(all, 'EMAIL', text, EMAIL);
  for (const p of PHONE_PATTERNS) collect(all, 'PHONE', text, p);
  if (all.length < 2) return all;

  const ranked = [...all].sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      PRIORITY[a.type] - PRIORITY[b.type] ||
      a.start - b.start,
  );
  const kept: PiiFinding[] = [];
  for (const f of ranked) {
    if (!kept.some((k) => f.start < k.end && k.start < f.end)) kept.push(f);
  }
  return kept.sort((a, b) => a.start - b.start);
}
