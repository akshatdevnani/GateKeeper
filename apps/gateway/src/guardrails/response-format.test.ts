import { describe, expect, it } from 'vitest';
import { validateResponseFormat } from './response-format.ts';

const completion = (content: unknown, extra: Record<string, unknown> = {}) => ({
  choices: [{ index: 0, message: { role: 'assistant', content, ...extra }, finish_reason: 'stop' }],
});

const schemaFormat = (schema: unknown) => ({
  type: 'json_schema',
  json_schema: { name: 'x', schema },
});

const personSchema = {
  type: 'object',
  properties: { name: { type: 'string' }, age: { type: 'integer', minimum: 0 } },
  required: ['name', 'age'],
  additionalProperties: false,
};

describe('validateResponseFormat', () => {
  it('skips missing and text formats', () => {
    expect(validateResponseFormat(undefined, completion('hi')).ok).toBe(true);
    expect(validateResponseFormat({ type: 'text' }, completion('hi'))).toMatchObject({ ok: true });
  });

  it('json_object accepts objects only', () => {
    const fmt = { type: 'json_object' };
    expect(validateResponseFormat(fmt, completion('{"a":1}'))).toEqual({ ok: true });
    expect(validateResponseFormat(fmt, completion('[1]')).ok).toBe(false);
    expect(validateResponseFormat(fmt, completion('not json')).ok).toBe(false);
    expect(validateResponseFormat(fmt, completion(null)).ok).toBe(false);
  });

  it('json_schema validates against the schema', () => {
    const fmt = schemaFormat(personSchema);
    expect(validateResponseFormat(fmt, completion('{"name":"Ada","age":36}'))).toEqual({
      ok: true,
    });
    expect(validateResponseFormat(fmt, completion('{"name":"Ada"}')).ok).toBe(false);
    expect(validateResponseFormat(fmt, completion('{"name":"Ada","age":-1}')).ok).toBe(false);
    expect(validateResponseFormat(fmt, completion('{"name":"Ada","age":1,"x":2}')).ok).toBe(false);
  });

  it('supports draft 2020-12 keywords', () => {
    const fmt = schemaFormat({
      type: 'array',
      prefixItems: [{ type: 'string' }, { type: 'number' }],
      items: false,
    });
    expect(validateResponseFormat(fmt, completion('["a",1]')).ok).toBe(true);
    expect(validateResponseFormat(fmt, completion('["a",1,2]')).ok).toBe(false);
  });

  it('never leaks content in reasons', () => {
    const secret = 'sk-very-secret-value';
    const results = [
      validateResponseFormat(
        schemaFormat(personSchema),
        completion(`{"name":"${secret}","age":"x"}`),
      ),
      validateResponseFormat(schemaFormat(personSchema), completion(`${secret} not json`)),
      validateResponseFormat({ type: 'json_object' }, completion(`["${secret}"]`)),
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain(secret);
    }
  });

  it('skips refusals and tool calls', () => {
    const fmt = schemaFormat(personSchema);
    expect(
      validateResponseFormat(fmt, completion(null, { refusal: 'I cannot help with that.' })),
    ).toEqual({ ok: true, skipped: 'refusal' });
    expect(validateResponseFormat(fmt, completion(null, { tool_calls: [{ id: 'c1' }] })).ok).toBe(
      true,
    );
  });

  it('skips oversized and invalid schemas', () => {
    const big = { type: 'object', description: 'x'.repeat(70 * 1024) };
    expect(validateResponseFormat(schemaFormat(big), completion('nope'))).toMatchObject({
      ok: true,
      skipped: expect.stringMatching(/./) as string,
    });
    const bad = { $ref: 'urn:does-not-exist' };
    expect(validateResponseFormat(schemaFormat(bad), completion('{}'))).toEqual({
      ok: true,
      skipped: 'invalid schema',
    });
    expect(validateResponseFormat(schemaFormat(undefined), completion('{}'))).toMatchObject({
      ok: true,
      skipped: expect.stringMatching(/./) as string,
    });
  });

  it('skips schemas that are not valid draft 2020-12', () => {
    const bad = { type: 'object', required: 'title' };
    for (const schema of [bad, { type: 'objekt' }, { properties: { a: { minLength: -1 } } }]) {
      expect(validateResponseFormat(schemaFormat(schema), completion('{"title":"Ready"}'))).toEqual(
        {
          ok: true,
          skipped: 'invalid schema',
        },
      );
    }
  });

  it('tolerates malformed completions', () => {
    expect(validateResponseFormat({ type: 'json_object' }, null)).toMatchObject({ ok: true });
    expect(validateResponseFormat({ type: 'json_object' }, { choices: [] })).toMatchObject({
      ok: true,
    });
  });

  it('keeps validating correctly across many distinct schemas (LRU eviction)', () => {
    for (let i = 0; i < 150; i += 1) {
      const fmt = schemaFormat({ type: 'object', required: [`k${i}`] });
      expect(validateResponseFormat(fmt, completion(`{"k${i}":1}`)).ok).toBe(true);
      expect(validateResponseFormat(fmt, completion('{}')).ok).toBe(false);
    }
    const first = schemaFormat({ type: 'object', required: ['k0'] });
    expect(validateResponseFormat(first, completion('{}')).ok).toBe(false);
  });
});
