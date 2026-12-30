export interface ErrorBody {
  message: string;
  type?: string;
  code?: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly type: string | undefined;
  readonly code: string | null | undefined;

  constructor(status: number, body: ErrorBody) {
    super(body.message);
    this.name = 'ApiError';
    this.status = status;
    this.type = body.type;
    this.code = body.code;
  }
}

/** Reads an OpenAI-shaped `{ error: { message, type, code } }` body, falling back to the status. */
export function parseErrorBody(data: unknown, status: number): ErrorBody {
  if (typeof data === 'object' && data !== null && 'error' in data) {
    const e = data.error;
    if (typeof e === 'object' && e !== null && typeof (e as ErrorBody).message === 'string') {
      return e as ErrorBody;
    }
  }
  return { message: `Request failed (HTTP ${status})` };
}

export async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function api<T>(
  path: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<T> {
  const { json, headers, ...rest } = init;
  const finalHeaders = new Headers(headers);
  let body = rest.body;
  if (json !== undefined) {
    finalHeaders.set('content-type', 'application/json');
    body = JSON.stringify(json);
  }
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...rest,
    headers: finalHeaders,
    body,
  });
  const data = await readJson(res);
  if (!res.ok) throw new ApiError(res.status, parseErrorBody(data, res.status));
  return data as T;
}

/** Normalises `[...]` or `{ data: [...] }` (or a named key) list responses. */
export function asList<T>(data: unknown, key = 'data'): T[] {
  if (Array.isArray(data)) return data as T[];
  if (typeof data === 'object' && data !== null) {
    const inner = (data as Record<string, unknown>)[key];
    if (Array.isArray(inner)) return inner as T[];
  }
  return [];
}
