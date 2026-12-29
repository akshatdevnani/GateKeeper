import { detect, PII_TYPES } from './detectors.ts';
import type { PiiFinding, PiiType } from './detectors.ts';

const LITERAL_PLACEHOLDER = /<([A-Z]+)_(\d+)>/g;
const ANY_PLACEHOLDER = /<[A-Z]+_\d+>/g;

/**
 * Per-request masking state. Each distinct value gets a stable `<TYPE_n>` placeholder
 * (numbered per type in order of first appearance), so the same raw request always
 * produces the same masked text. Not shared across requests or tenants.
 */
export class PiiSession {
  readonly #byValue = new Map<string, string>();
  readonly #byPlaceholder = new Map<string, string>();
  readonly #counter = new Map<PiiType, number>();
  readonly #reserved = new Map<string, Set<number>>();
  #maxLength = 0;

  /**
   * Records placeholder-looking text already present in the input (e.g. a literal `<EMAIL_1>`)
   * so numbering skips it. `maskMessages` calls this for every text before masking anything;
   * call it yourself if you mask several strings with `mask` and want literals in later ones respected.
   */
  reserve(text: string): void {
    for (const m of text.matchAll(LITERAL_PLACEHOLDER)) {
      const type = m[1] ?? '';
      const n = Number(m[2]);
      let set = this.#reserved.get(type);
      if (!set) this.#reserved.set(type, (set = new Set()));
      set.add(n);
    }
  }

  /** Replaces every PII finding in `text` with its placeholder. */
  mask(text: string): string {
    this.reserve(text);
    const findings = detect(text);
    if (findings.length === 0) return text;
    let out = '';
    let pos = 0;
    for (const f of findings) {
      out += text.slice(pos, f.start) + this.#placeholderFor(f);
      pos = f.end;
    }
    return out + text.slice(pos);
  }

  /** Puts the original values back, replacing only placeholders this session issued. */
  restore(text: string): string {
    if (this.#byPlaceholder.size === 0 || !text.includes('<')) return text;
    return text.replace(ANY_PLACEHOLDER, (p) => this.#byPlaceholder.get(p) ?? p);
  }

  /** True when `type`+`value` was masked by this session (used to ignore legitimate echoes in output scans). */
  issued(type: PiiType, value: string): boolean {
    return this.#byValue.has(`${type}\u0000${value}`);
  }

  /** Issued placeholders (e.g. `<EMAIL_1>`), in issue order. */
  get placeholders(): string[] {
    return [...this.#byPlaceholder.keys()];
  }

  /** Length of the longest issued placeholder (0 when none). */
  get maxPlaceholderLength(): number {
    return this.#maxLength;
  }

  /** Number of distinct values masked, per type. */
  get counts(): Record<PiiType, number> {
    const counts = Object.fromEntries(PII_TYPES.map((t) => [t, 0])) as Record<PiiType, number>;
    for (const p of this.#byPlaceholder.keys()) {
      const type = p.slice(1, p.lastIndexOf('_')) as PiiType;
      counts[type]++;
    }
    return counts;
  }

  get isEmpty(): boolean {
    return this.#byPlaceholder.size === 0;
  }

  #placeholderFor(f: PiiFinding): string {
    const key = `${f.type}\u0000${f.value}`;
    const existing = this.#byValue.get(key);
    if (existing) return existing;
    const reserved = this.#reserved.get(f.type);
    let n = (this.#counter.get(f.type) ?? 0) + 1;
    while (reserved?.has(n)) n++;
    this.#counter.set(f.type, n);
    const placeholder = `<${f.type}_${n}>`;
    this.#byValue.set(key, placeholder);
    this.#byPlaceholder.set(placeholder, f.value);
    if (placeholder.length > this.#maxLength) this.#maxLength = placeholder.length;
    return placeholder;
  }
}

/** Creates a fresh masking session for one request. */
export function createSession(): PiiSession {
  return new PiiSession();
}
