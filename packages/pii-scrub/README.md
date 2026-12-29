# @gatekeeper/pii-scrub

Pure TypeScript PII and secret detectors with reversible placeholders and a streaming-safe restorer. No dependencies, no
imports from `apps/`. Used by the gateway's input guardrails (mask before the provider) and output guardrails (restore).

## Detectors

| Type      | Matches                                                                                                                                                  | Validation / guard                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `SECRET`  | OpenAI `sk-`/`sk-proj-`, Anthropic `sk-ant-`, Groq `gsk_`, Google `AIza…`, GitHub `ghp_/gho_/ghu_/ghs_/ghr_/github_pat_`, AWS `AKIA/ASIA`, Slack `xox[abprs]-`, Stripe `sk_live_/rk_live_`, Gatekeeper `gk_`, JWT, PEM private-key blocks | Prefix + minimum length, token-boundary lookbehind; PEM body bounded to 16 KiB (a truncated block is masked to end of text) |
| `CARD`    | 13–19 digits, single space/dash between groups                                                                                                           | **Luhn**, plausible first digit (3–6, or 2221–2720), not all one digit; finds a card behind a stray short digit group |
| `AADHAAR` | 12 digits (`dddd dddd dddd`, dashes or contiguous), first digit 2–9                                                                                      | **Verhoeff**; not glued to letters, `-` or `.`                                                                       |
| `PAN`     | `AAAAA9999A` with 4th letter in `ABCFGHLJPT`                                                                                                             | Uppercase only, word-bounded                                                                                        |
| `EMAIL`   | `local@domain.tld` (local ≤ 64 chars, alphabetic TLD)                                                                                                    | Needs a dotted domain (`a@b`, `@mention` ignored)                                                                   |
| `PHONE`   | `+<cc>` E.164-style (8–15 digits, single separators), Indian mobile `[6-9]xxxxxxxxx` with optional `+91/0091/91/0`, NANP `(415) 555-2671` / `415-555-2671` | Not inside a longer number or token; areas/exchanges start 2–9 for NANP                                             |

Overlaps keep the longer span; ties go to `SECRET > CARD > AADHAAR > PAN > EMAIL > PHONE`.
All patterns are linear (no nested quantifiers; candidates anchored by lookbehinds). 4 KB of mixed text masks in well under 1 ms.

## API

```ts
import {
  createSession,
  createStreamRestorer,
  maskMessages,
  scan,
  detect,
} from '@gatekeeper/pii-scrub';

const session = createSession(); // one per request
const messages = maskMessages(body.messages, session); // new array; input untouched
// ... call the provider with `messages` ...
const text = session.restore(completion); // non-stream
const stream = createStreamRestorer(session); // streaming, one per output field
out = stream.push(delta); // emit immediately except a possible partial "<EMAIL_"
tail = stream.flush(); // at end of stream
const leaks = scan(text, session); // PII the session did not issue (log counts only)
```

| Export                                  | Purpose                                                                                                          |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `detect(text): PiiFinding[]`            | Non-overlapping findings `{ type, start, end, value }`, sorted by `start`                                        |
| `createSession(): PiiSession`           | Per-request state. `mask(text)`, `restore(text)`, `reserve(text)`, `issued(type, value)`, `placeholders`, `counts` (distinct values per type), `isEmpty`, `maxPlaceholderLength` |
| `createStreamRestorer(session)`         | `{ push(delta): string; flush(): string }`; holds back only a trailing fragment that could become an issued placeholder |
| `scan(text, session?): PiiFinding[]`    | Output leak check; with a session, ignores values it masked                                                      |
| `maskMessages(messages, session): M[]`  | Masks string `content` and `text` parts of every role; other parts/fields are kept as-is                         |
| `luhnValid`, `verhoeffValid`, `verhoeffCheckDigit` | The checksum helpers                                                                                  |

Placeholders are `<TYPE_n>`, numbered per type by first appearance; the same value reuses its placeholder, so the same raw
request always yields the same masked text (the exact cache key relies on this). Placeholder-like text already in the input
(`<EMAIL_1>`) is reserved first and numbering skips it; `restore` only replaces placeholders the session issued, in one pass.

## Limitations

- Names, addresses, dates of birth and free-text identifiers are **not** detected (regex only, no NER).
- The model may rewrite, translate or drop a placeholder; it then stays as written and cannot be restored.
- Same value in different formats (`4111 1111…` vs `4111-1111…`) gets different placeholders.
- A 10-digit run starting 6–9 is treated as an Indian mobile number, and a Luhn-valid 13–19 digit run starting 3–6 as a card; a
  few ids will be masked. Aadhaar/card checksums are heuristics, not proof of a real identity.
- Generic high-entropy secrets without a known prefix are not detected.
- Literal placeholders appearing in a later `mask` call (not via `maskMessages`) after the same placeholder was issued cannot be told apart.
- Tool-call arguments and image parts are not scanned.

## Tests

`pnpm exec vitest run packages/pii-scrub` (pure unit tests, no services): true/false positives per detector, overlaps, collision
with literal placeholders, determinism, a stream restorer test over every split point, adversarial-input timing, and a 4 KB mask benchmark.
