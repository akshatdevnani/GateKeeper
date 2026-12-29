import { createHash } from 'node:crypto';
import { Validator } from '@cfworker/json-schema';

export type ResponseFormatResult = { ok: true; skipped?: string } | { ok: false; reason: string };

const MAX_SCHEMA_BYTES = 64 * 1024;
const CACHE_SIZE = 100;

// Map preserves insertion order, which gives a simple LRU: re-insert on hit, evict the oldest.
const validators = new Map<string, Validator | null>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SCHEMA_REF = { $ref: '#/$defs/schema' };
const SCHEMA_LIST = { type: 'array', minItems: 1, items: SCHEMA_REF };
const SCHEMA_MAP = { type: 'object', additionalProperties: SCHEMA_REF };
const COUNT = { type: 'integer', minimum: 0 };
const STRINGS = { type: 'array', items: { type: 'string' } };
const TYPE_NAMES = { enum: ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'] };

// @cfworker/json-schema ships no metaschema, so this covers the keyword shapes that matter for
// output validation; a schema that fails it is skipped rather than rejecting good output.
const META_SCHEMA = {
  $defs: {
    schema: {
      type: ['object', 'boolean'],
      properties: {
        type: { anyOf: [TYPE_NAMES, { type: 'array', items: TYPE_NAMES, uniqueItems: true }] },
        required: { ...STRINGS, uniqueItems: true },
        enum: { type: 'array' },
        properties: SCHEMA_MAP,
        patternProperties: SCHEMA_MAP,
        $defs: SCHEMA_MAP,
        dependentSchemas: SCHEMA_MAP,
        dependentRequired: { type: 'object', additionalProperties: STRINGS },
        additionalProperties: SCHEMA_REF,
        unevaluatedProperties: SCHEMA_REF,
        unevaluatedItems: SCHEMA_REF,
        propertyNames: SCHEMA_REF,
        items: SCHEMA_REF,
        contains: SCHEMA_REF,
        not: SCHEMA_REF,
        if: SCHEMA_REF,
        then: SCHEMA_REF,
        else: SCHEMA_REF,
        allOf: SCHEMA_LIST,
        anyOf: SCHEMA_LIST,
        oneOf: SCHEMA_LIST,
        prefixItems: SCHEMA_LIST,
        minimum: { type: 'number' },
        maximum: { type: 'number' },
        exclusiveMinimum: { type: 'number' },
        exclusiveMaximum: { type: 'number' },
        multipleOf: { type: 'number', exclusiveMinimum: 0 },
        minLength: COUNT,
        maxLength: COUNT,
        minItems: COUNT,
        maxItems: COUNT,
        minProperties: COUNT,
        maxProperties: COUNT,
        minContains: COUNT,
        maxContains: COUNT,
        uniqueItems: { type: 'boolean' },
        pattern: { type: 'string' },
        format: { type: 'string' },
        $ref: { type: 'string' },
        $id: { type: 'string' },
        $anchor: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
      },
    },
  },
  ...SCHEMA_REF,
};

let metaValidator: Validator | undefined;

function isWellFormedSchema(schema: unknown): boolean {
  metaValidator ??= new Validator(META_SCHEMA, '2020-12', true);
  return metaValidator.validate(schema).valid;
}

function getValidator(schema: unknown): { validator: Validator } | { skipped: string } {
  let json: string | undefined;
  try {
    json = JSON.stringify(schema);
  } catch {
    return { skipped: 'schema not serialisable' };
  }
  if (json === undefined) return { skipped: 'schema missing' };
  if (Buffer.byteLength(json) > MAX_SCHEMA_BYTES) return { skipped: 'schema too large' };
  const key = createHash('sha256').update(json).digest('hex');
  const cached = validators.get(key);
  if (cached !== undefined) {
    validators.delete(key);
    validators.set(key, cached);
    return cached ? { validator: cached } : { skipped: 'invalid schema' };
  }
  let built: Validator | null;
  try {
    built = isWellFormedSchema(schema)
      ? new Validator(schema as ConstructorParameters<typeof Validator>[0], '2020-12', true)
      : null;
  } catch {
    built = null;
  }
  validators.set(key, built);
  if (validators.size > CACHE_SIZE) {
    const oldest = validators.keys().next();
    if (!oldest.done) validators.delete(oldest.value);
  }
  return built ? { validator: built } : { skipped: 'invalid schema' };
}

function firstChoiceMessage(completion: unknown): Record<string, unknown> | null {
  if (!isRecord(completion) || !Array.isArray(completion.choices)) return null;
  const choice: unknown = completion.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) return null;
  return choice.message;
}

/**
 * Checks a non-stream chat completion against the request's `response_format`.
 * `json_object` needs content that parses to a JSON object; `json_schema` also validates it
 * (draft 2020-12, interpreted, never compiled to code). Missing or `text` formats, refusals,
 * oversized or invalid schemas are skipped. Reasons never include the model output.
 */
export function validateResponseFormat(
  responseFormat: unknown,
  completion: unknown,
): ResponseFormatResult {
  if (!isRecord(responseFormat)) return { ok: true, skipped: 'no response_format' };
  const type = responseFormat.type;
  if (type !== 'json_object' && type !== 'json_schema') {
    return { ok: true, skipped: 'response_format is not json' };
  }

  let schemaCheck: { validator: Validator } | { skipped: string } | null = null;
  if (type === 'json_schema') {
    const spec = responseFormat.json_schema;
    schemaCheck = getValidator(isRecord(spec) ? spec.schema : undefined);
    if ('skipped' in schemaCheck) return { ok: true, skipped: schemaCheck.skipped };
  }

  const message = firstChoiceMessage(completion);
  if (!message) return { ok: true, skipped: 'no message' };
  if (typeof message.refusal === 'string' && message.refusal.length > 0) {
    return { ok: true, skipped: 'refusal' };
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    return { ok: true, skipped: 'tool call' };
  }
  const content = message.content;
  if (typeof content !== 'string') return { ok: false, reason: 'content is not a string' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'content is not valid JSON' };
  }

  if (type === 'json_object') {
    return isRecord(parsed) ? { ok: true } : { ok: false, reason: 'content is not a JSON object' };
  }

  if (schemaCheck === null || 'skipped' in schemaCheck) return { ok: true, skipped: 'no schema' };
  let result: ReturnType<Validator['validate']>;
  try {
    result = schemaCheck.validator.validate(parsed);
  } catch {
    // Schema problems such as unresolved $refs only surface at validation time.
    return { ok: true, skipped: 'invalid schema' };
  }
  if (result.valid) return { ok: true };
  const first = result.errors[0];
  return {
    ok: false,
    reason: first
      ? `content does not match schema (${first.keyword} at ${first.keywordLocation})`
      : 'content does not match schema',
  };
}
