import { describe, expect, it } from 'vitest';
import {
  createSession,
  createStreamRestorer,
  detect,
  luhnValid,
  maskMessages,
  scan,
  verhoeffCheckDigit,
  verhoeffValid,
} from './index.ts';
import type { PiiType } from './index.ts';

const types = (text: string): PiiType[] => detect(text).map((f) => f.type);
const aadhaar = (payload: string): string => payload + verhoeffCheckDigit(payload);

describe('validators', () => {
  it('luhn', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('378282246310005')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    expect(luhnValid('')).toBe(false);
    expect(luhnValid('41a1')).toBe(false);
  });

  it('verhoeff', () => {
    expect(verhoeffCheckDigit('236')).toBe(3);
    expect(verhoeffValid('2363')).toBe(true);
    expect(verhoeffValid('2364')).toBe(false);
    expect(verhoeffValid(aadhaar('23456789012'))).toBe(true);
  });
});

describe('detectors: true positives', () => {
  it.each([
    ['EMAIL', 'mail me at jane.doe+tag@example.co.uk please'],
    ['EMAIL', 'x@y.io'],
    ['PHONE', 'call +44 20 7946 0958 now'],
    ['PHONE', 'call +14155552671 now'],
    ['PHONE', 'mobile 9876543210 ok'],
    ['PHONE', 'mobile +91 98765 43210 ok'],
    ['PHONE', 'mobile 098765-43210 ok'],
    ['PHONE', 'office (415) 555-2671'],
    ['PHONE', 'office 415-555-2671.'],
    ['CARD', 'card 4111111111111111'],
    ['CARD', 'card 4111 1111 1111 1111.'],
    ['CARD', 'card 5500-0055-5555-5559'],
    ['CARD', 'amex 3782 822463 10005'],
    ['AADHAAR', `id ${aadhaar('23456789012')}`],
    ['PAN', 'pan ABCPD1234E here'],
  ] as [PiiType, string][])('%s in %j', (type, text) => {
    expect(types(text)).toEqual([type]);
  });

  it('formatted aadhaar', () => {
    const a = aadhaar('23456789012');
    const spaced = `${a.slice(0, 4)} ${a.slice(4, 8)} ${a.slice(8)}`;
    const f = detect(`aadhaar: ${spaced}`);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ type: 'AADHAAR', value: spaced });
  });

  it('returns exact offsets', () => {
    const text = 'a jane@example.com b';
    expect(detect(text)).toEqual([{ type: 'EMAIL', start: 2, end: 18, value: 'jane@example.com' }]);
  });

  const secrets = [
    'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
    'sk-proj-' + 'a1B2c3D4e5F6g7H8i9J0k1L2_-x',
    'sk-ant-api03-' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
    'gsk_' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
    'AIza' + 'SyA1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q',
    'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    'github_pat_' + '11ABCDEFG0abcdefghij_klmnopqrstuvwx',
    'AKIA' + 'IOSFODNN7EXAMPLE',
    'xoxb-' + '1234567890-abcdefghij',
    'sk_live_' + 'a1B2c3D4e5F6g7H8i9J0',
    'rk_live_' + 'a1B2c3D4e5F6g7H8i9J0',
    'gk_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6',
    'eyJhbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxMjM0NTYifQ.' + 'SflKxwRJSMeKKF2QT4fwpMeJf36POk',
  ];
  it.each(secrets)('secret %#', (secret) => {
    const f = detect(`token=${secret} end`);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ type: 'SECRET', value: secret });
  });

  it('PEM private key block and truncated block', () => {
    const pem = `-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----`;
    const f = detect(`key:\n${pem}\nafter`);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ type: 'SECRET', value: pem });
    const cut = detect('-----BEGIN PRIVATE KEY-----\nMIIEow');
    expect(cut).toHaveLength(1);
    expect(cut[0]?.type).toBe('SECRET');
  });
});

describe('detectors: false positives', () => {
  it.each([
    'order 1234567890123456 shipped',
    'timestamp 1700000000000 ms',
    'unix 1700000000',
    'date 2024-01-15 and 15/01/2024',
    'version 1.2.3 and 10.0.19045.3693',
    'ip 192.168.100.200',
    'order ORD-9876543210',
    'zip 560001 and amount 100000.50',
    'uuid 123e4567-e89b-12d3-a456-426614174000',
    'user@localhost and @mention and a@b',
    'the task-force-for-a-very-long-identifier-name and risk-assessment-of-everything',
    'ABCDE1234F is not a pan (E is not a holder type)',
    'price 4111111111111112 fails luhn',
    '0000000000000000',
    'call 12345',
    'id 234567890123 fails verhoeff',
    'isbn 9780306406157',
    'AKIAshort and sk-short and gsk_short',
    'hex a3f5c9d1e7b24680a3f5c9d1e7b24680',
  ])('does not flag %j', (text) => {
    expect(detect(text)).toEqual([]);
  });

  it('does not take a mobile number out of a longer digit run', () => {
    expect(detect('98765432101234')).toEqual([]);
  });

  it('finds a card behind a short digit group', () => {
    const f = detect('12 4111 1111 1111 1111');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ type: 'CARD', value: '4111 1111 1111 1111' });
  });

  it('finds a card that follows another long number (no skipping past rejected spans)', () => {
    const f = detect('Reference 1234567890 4111 1111 1111 1111');
    expect(f.filter((x) => x.type === 'CARD').map((x) => x.value)).toEqual(['4111 1111 1111 1111']);
    const g = detect('ids 98765432109876 - 5500-0055-5555-5559 and 4111111111111111');
    expect(g.filter((x) => x.type === 'CARD').map((x) => x.value)).toEqual([
      '5500-0055-5555-5559',
      '4111111111111111',
    ]);
  });
});

describe('overlaps', () => {
  it('longer span wins: email containing a secret-like token keeps the whole email', () => {
    const t = `${'gk_' + 'a1B2c3D4e5F6g7H8i9J0k1L2'}@example.com`;
    const f = detect(t);
    expect(f).toHaveLength(1);
    expect(f[0]?.type).toBe('EMAIL');
  });

  it('card beats the phone/aadhaar sub-spans inside it', () => {
    expect(types('4111 1111 1111 1111')).toEqual(['CARD']);
    expect(types('6011111111111117')).toEqual(['CARD']);
  });

  it('equal span: aadhaar beats phone', () => {
    const a = aadhaar('91234567890');
    expect(a).toHaveLength(12);
    expect(types(a)).toEqual(['AADHAAR']);
  });

  it('findings never overlap and are sorted', () => {
    const t = 'a@b.com +14155552671 4111111111111111 ABCPD1234E 9876543210';
    const f = detect(t);
    expect(f.map((x) => x.type)).toEqual(['EMAIL', 'PHONE', 'CARD', 'PAN', 'PHONE']);
    for (let i = 1; i < f.length; i++) expect(f[i]!.start).toBeGreaterThanOrEqual(f[i - 1]!.end);
  });
});

describe('session mask/restore', () => {
  it('masks, reuses placeholders for equal values and numbers per type', () => {
    const s = createSession();
    const out = s.mask('a@x.com, b@x.com, a@x.com and 4111111111111111');
    expect(out).toBe('<EMAIL_1>, <EMAIL_2>, <EMAIL_1> and <CARD_1>');
    expect(s.counts).toEqual({ SECRET: 0, CARD: 1, AADHAAR: 0, PAN: 0, EMAIL: 2, PHONE: 0 });
    expect(s.isEmpty).toBe(false);
    expect(s.restore(out)).toBe('a@x.com, b@x.com, a@x.com and 4111111111111111');
  });

  it('is deterministic across sessions and keeps numbering across calls', () => {
    const run = () => {
      const s = createSession();
      return [s.mask('x a@x.com'), s.mask('b@x.com a@x.com')];
    };
    expect(run()).toEqual(run());
    expect(run()).toEqual(['x <EMAIL_1>', '<EMAIL_2> <EMAIL_1>']);
  });

  it('clean text is returned unchanged and the session stays empty', () => {
    const s = createSession();
    expect(s.mask('nothing here')).toBe('nothing here');
    expect(s.isEmpty).toBe(true);
    expect(s.maxPlaceholderLength).toBe(0);
  });

  it('numbering skips placeholders literally present in the input', () => {
    const s = createSession();
    const out = s.mask('keep <EMAIL_1> and <EMAIL_2> but hide a@x.com and b@x.com');
    expect(out).toBe('keep <EMAIL_1> and <EMAIL_2> but hide <EMAIL_3> and <EMAIL_4>');
    expect(s.restore('<EMAIL_1> <EMAIL_3>')).toBe('<EMAIL_1> a@x.com');
  });

  it('restores only placeholders it issued', () => {
    const s = createSession();
    s.mask('a@x.com');
    expect(s.restore('<EMAIL_1> <EMAIL_2> <PHONE_1> <foo>')).toBe(
      'a@x.com <EMAIL_2> <PHONE_1> <foo>',
    );
  });

  it('restore is a single pass (restored values are not re-expanded)', () => {
    const s = createSession();
    s.mask('a@x.com');
    expect(s.restore('<EMAIL_1><EMAIL_1>')).toBe('a@x.coma@x.com');
  });

  it('reports max placeholder length', () => {
    const s = createSession();
    s.mask('a@x.com');
    expect(s.maxPlaceholderLength).toBe('<EMAIL_1>'.length);
  });
});

describe('maskMessages', () => {
  it('masks strings and text parts of every role without mutating the input', () => {
    const messages = [
      { role: 'system', content: 'owner is boss@corp.com' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'call 9876543210' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      { role: 'assistant', content: null, tool_calls: [{ id: 'x' }] },
      { role: 'user', content: 'again boss@corp.com' },
    ];
    const snapshot = structuredClone(messages);
    const s = createSession();
    const out = maskMessages(messages, s);
    expect(messages).toEqual(snapshot);
    expect(out[0]?.content).toBe('owner is <EMAIL_1>');
    expect(out[1]?.content).toEqual([
      { type: 'text', text: 'call <PHONE_1>' },
      messages[1]!.content![1],
    ]);
    expect(out[2]).toBe(messages[2]);
    expect(out[3]?.content).toBe('again <EMAIL_1>');
  });

  it('reserves literals from later messages before numbering', () => {
    const s = createSession();
    const out = maskMessages(
      [
        { role: 'user', content: 'a@x.com' },
        { role: 'user', content: 'literal <EMAIL_1> here' },
      ],
      s,
    );
    expect(out[0]?.content).toBe('<EMAIL_2>');
    expect(out[1]?.content).toBe('literal <EMAIL_1> here');
  });
});

describe('scan', () => {
  it('reports PII that the session did not issue', () => {
    const s = createSession();
    s.mask('a@x.com');
    const restored = 'you wrote a@x.com; also try other@y.com';
    const found = scan(restored, s);
    expect(found.map((f) => f.value)).toEqual(['other@y.com']);
    expect(scan(restored)).toHaveLength(2);
  });
});

describe('stream restorer', () => {
  const source = createSession();
  const masked = source.mask(
    'Mail a@x.com or b@x.com, card 4111111111111111, ph +14155552671, 10 < 20 and <b> <EMAIL_9> <',
  );
  const expected = source.restore(masked);

  it('uses placeholders in the fixture', () => {
    expect(masked).toContain('<EMAIL_1>');
    expect(masked).toContain('<CARD_1>');
  });

  it('every single split point gives the same text', () => {
    for (let i = 0; i <= masked.length; i++) {
      const r = createStreamRestorer(source);
      const out = r.push(masked.slice(0, i)) + r.push(masked.slice(i)) + r.flush();
      expect(out).toBe(expected);
    }
  });

  it('every pair of split points and one-char deltas', () => {
    const r = createStreamRestorer(source);
    let out = '';
    for (const ch of masked) out += r.push(ch);
    expect(out + r.flush()).toBe(expected);
    for (let i = 0; i < masked.length; i += 3) {
      for (let j = i; j < masked.length; j += 5) {
        const q = createStreamRestorer(source);
        const o =
          q.push(masked.slice(0, i)) +
          q.push(masked.slice(i, j)) +
          q.push(masked.slice(j)) +
          q.flush();
        expect(o).toBe(expected);
      }
    }
  });

  it('holds back only a possible placeholder prefix', () => {
    const r = createStreamRestorer(source);
    expect(r.push('hello world ')).toBe('hello world ');
    expect(r.push('<EMA')).toBe('');
    expect(r.push('IL_1')).toBe('');
    expect(r.push('> ok')).toBe('a@x.com ok');
    expect(r.push('1 < 2 <b')).toBe('1 < 2 <b');
    expect(r.push('<')).toBe('');
    expect(r.flush()).toBe('<');
    expect(r.flush()).toBe('');
  });

  it('passes through untouched when the session is empty', () => {
    const r = createStreamRestorer(createSession());
    expect(r.push('<EMAIL_1')).toBe('<EMAIL_1');
    expect(r.flush()).toBe('');
  });

  it('does not delay a prefix of a non-issued placeholder', () => {
    const r = createStreamRestorer(source);
    expect(r.push('<PHONE_1')).toBe('');
    expect(r.push('2>')).toBe('<PHONE_12>');
  });
});

describe('performance and safety', () => {
  const sentence =
    'Please review the quarterly report for Project Atlas, version 2.4.1, dated 2024-03-15. ' +
    'Contact jane.doe@example.com or +91 98765 43210 about invoice 1234567. ';
  const block =
    `${sentence}Card 4111 1111 1111 1111, PAN ABCPD1234E, key ${'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2'}. ` +
    'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor. ';
  const text = block.repeat(Math.ceil(4096 / block.length)).slice(0, 4096);

  it('masks 4 KB of mixed text well under 5 ms on average', () => {
    for (let i = 0; i < 50; i++) createSession().mask(text);
    const runs = 200;
    const t0 = performance.now();
    for (let i = 0; i < runs; i++) createSession().mask(text);
    const avg = (performance.now() - t0) / runs;
    expect(avg).toBeLessThan(5);
  });

  it.each([
    ['digits', '1'.repeat(4000)],
    ['digit groups', '1 '.repeat(2000)],
    ['local part', 'a'.repeat(4000)],
    ['email-ish', 'a.'.repeat(2000) + '@'],
    ['dashes', 'a-'.repeat(2000)],
    ['labels', 'a@' + 'b.'.repeat(2000)],
    ['pem', '-----BEGIN PRIVATE KEY-----'.repeat(150)],
    ['plus', '+1 '.repeat(1300)],
  ])('adversarial input %s stays fast', (_name, input) => {
    const t0 = performance.now();
    detect(input);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});
