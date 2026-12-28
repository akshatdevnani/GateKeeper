import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { SseEventTooLargeError, SseParser } from './parser.ts';
import { SseClosedError, createSseWriter, formatData } from './writer.ts';

const enc = new TextEncoder();

function parseAll(bytes: Uint8Array, splits: number[] = []): ReturnType<SseParser['feed']> {
  const parser = new SseParser();
  const events: ReturnType<SseParser['feed']> = [];
  let prev = 0;
  for (const s of [...splits, bytes.length]) {
    events.push(...parser.feed(bytes.subarray(prev, s)));
    prev = s;
  }
  events.push(...parser.flush());
  return events;
}

const FIXTURES: Record<string, string> = {
  lf: 'data: {"a":1}\n\ndata: [DONE]\n\n',
  crlf: 'data: one\r\n\r\ndata: two\r\n\r\n',
  cr: 'data: one\r\rdata: two\r\r',
  mixed: 'data: a\r\n\ndata: b\n\r\ndata: c\r\r',
  comments: ': keep-alive\n\ndata: x\n: inline comment\ndata: y\n\n',
  fields: 'event: ping\nid: 7\nretry: 1500\ndata: hello\n\n',
  utf8: 'data: héllo ✓ 😀 日本語\n\ndata: ok\n\n',
  bom: '\ufeffdata: first\n\n',
};

describe('SseParser', () => {
  for (const [name, text] of Object.entries(FIXTURES)) {
    it(`gives identical events at every split offset (${name})`, () => {
      const bytes = enc.encode(text);
      const expected = parseAll(bytes);
      expect(expected.length).toBeGreaterThan(0);
      for (let i = 1; i < bytes.length; i++) {
        expect(parseAll(bytes, [i])).toEqual(expected);
      }
      // Byte-by-byte is the worst case.
      expect(parseAll(bytes, [...Array(bytes.length).keys()].slice(1))).toEqual(expected);
    });
  }

  it('keeps raw text so events can be forwarded unchanged', () => {
    const events = parseAll(enc.encode(FIXTURES['crlf']));
    expect(events.map((e) => e.raw)).toEqual(['data: one\r\n\r\n', 'data: two\r\n\r\n']);
    expect(events.map((e) => e.raw).join('')).toBe(FIXTURES['crlf']);
  });

  it('handles all three line endings', () => {
    expect(parseAll(enc.encode(FIXTURES['cr'])).map((e) => e.data)).toEqual(['one', 'two']);
    expect(parseAll(enc.encode(FIXTURES['mixed'])).map((e) => e.data)).toEqual(['a', 'b', 'c']);
  });

  it('ignores comments for data but keeps them in raw, and exposes bare comments as control', () => {
    const [control, event] = parseAll(enc.encode(FIXTURES['comments']));
    expect(control).toMatchObject({ kind: 'control', data: '', raw: ': keep-alive\n\n' });
    expect(event?.kind).toBe('data');
    expect(event?.data).toBe('x\ny');
    expect(event?.raw).toBe('data: x\n: inline comment\ndata: y\n\n');
  });

  it('exposes id/retry-only blocks as control and drops stray blank lines', () => {
    const events = parseAll(enc.encode('\n\nid: 5\nretry: 10\n\ndata: a\n\n'));
    expect(events.map((e) => [e.kind, e.raw])).toEqual([
      ['control', 'id: 5\nretry: 10\n\n'],
      ['data', 'data: a\n\n'],
    ]);
  });

  it('joins multi-line data with newlines and strips one leading space', () => {
    const [event] = parseAll(enc.encode('data:  a\ndata\ndata: c\n\n'));
    expect(event?.data).toBe(' a\n\nc');
  });

  it('exposes event, id and retry', () => {
    const [event] = parseAll(enc.encode(FIXTURES['fields']));
    expect(event).toMatchObject({ event: 'ping', id: '7', retry: 1500, data: 'hello' });
  });

  it('ignores an id containing NUL and a non-numeric retry', () => {
    const [event] = parseAll(enc.encode('id: a\0b\nretry: soon\ndata: x\n\n'));
    expect(event?.id).toBeUndefined();
    expect(event?.retry).toBeUndefined();
  });

  it('strips a BOM at the start only', () => {
    const [event] = parseAll(enc.encode(FIXTURES['bom']));
    expect(event?.data).toBe('first');
    const parser = new SseParser();
    expect(parser.feed('\ufeff').length).toBe(0);
    expect(parser.feed('data: y\n\n')[0]?.data).toBe('y');
  });

  it('decodes multi-byte UTF-8 split inside a character', () => {
    const bytes = enc.encode('data: 😀\n\n');
    const parser = new SseParser();
    const out = [...parser.feed(bytes.subarray(0, 8)), ...parser.feed(bytes.subarray(8))];
    expect(out.map((e) => e.data)).toEqual(['😀']);
  });

  it('discards an unterminated event at flush but dispatches a CR-terminated one', () => {
    const parser = new SseParser();
    expect(parser.feed('data: partial').length).toBe(0);
    expect(parser.hasPendingData).toBe(true);
    expect(parser.flush()).toEqual([]);

    const p2 = new SseParser();
    expect([...p2.feed('data: x\r\r'), ...p2.flush()]).toHaveLength(1);
  });

  it('throws a typed error when one event exceeds the limit', () => {
    const parser = new SseParser({ maxEventChars: 1024 });
    expect(() => parser.feed(`data: ${'x'.repeat(2000)}`)).toThrow(SseEventTooLargeError);
    const multi = new SseParser({ maxEventChars: 1024 });
    expect(() => {
      for (let i = 0; i < 100; i++) multi.feed('data: xxxxxxxxxxxxxxxxxxxx\n');
    }).toThrow(SseEventTooLargeError);
  });

  it('does not count already dispatched events against the limit', () => {
    const parser = new SseParser({ maxEventChars: 64 });
    for (let i = 0; i < 100; i++) expect(parser.feed('data: 0123456789\n\n')).toHaveLength(1);
  });

  it('rejects a complete event larger than the limit', () => {
    const parser = new SseParser({ maxEventChars: 10 });
    expect(() => parser.feed('data: 12345\n\n')).toThrow(SseEventTooLargeError); // 13 chars
    const multi = new SseParser({ maxEventChars: 10 });
    expect(() => multi.feed('data: a\ndata: b\n\n')).toThrow(SseEventTooLargeError);
    const split = new SseParser({ maxEventChars: 10 });
    split.feed('data: 1\n');
    expect(() => split.feed('data: 2\n\n')).toThrow(SseEventTooLargeError);
  });

  it('does not rescan an unterminated line on every feed', () => {
    const parser = new SseParser({ maxEventChars: 1_000_000 });
    const started = performance.now();
    for (let i = 0; i < 20_000; i++) parser.feed('0123456789');
    expect(performance.now() - started).toBeLessThan(500);
    expect(parser.hasPendingData).toBe(true);
  });
});

describe('formatData', () => {
  it('formats strings and objects', () => {
    expect(formatData('[DONE]')).toBe('data: [DONE]\n\n');
    expect(formatData({ a: 1 })).toBe('data: {"a":1}\n\n');
  });

  it('splits embedded newlines into multiple data lines', () => {
    expect(formatData('a\nb')).toBe('data: a\ndata: b\n\n');
  });
});

describe('createSseWriter', () => {
  it('resolves immediately when the buffer has room', async () => {
    const sink = new PassThrough();
    const writer = createSseWriter(sink);
    await writer.write('data: 1\n\n');
    expect(String(sink.read())).toBe('data: 1\n\n');
  });

  it('waits for drain under backpressure', async () => {
    const sink = new PassThrough({ highWaterMark: 4 });
    const writer = createSseWriter(sink);
    let resolved = false;
    const pending = writer.write('data: a long enough payload\n\n').then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    sink.resume();
    await pending;
    expect(resolved).toBe(true);
  });

  it('rejects a pending write when the client disconnects', async () => {
    const sink = new PassThrough({ highWaterMark: 4 });
    const writer = createSseWriter(sink);
    const pending = writer.write('data: a long enough payload\n\n');
    sink.destroy();
    await expect(pending).rejects.toBeInstanceOf(SseClosedError);
    expect(writer.closed).toBe(true);
    await expect(writer.write('x')).rejects.toBeInstanceOf(SseClosedError);
  });

  it('end() is idempotent', () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const writer = createSseWriter(sink);
    writer.end();
    writer.end();
    expect(sink.writableEnded).toBe(true);
  });
});
