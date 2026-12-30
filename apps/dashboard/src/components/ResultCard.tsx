import type { ChatResult } from '../api/playground.ts';
import { formatMs } from '../lib/format.ts';
import { formatMicros } from '../lib/money.ts';
import { stageDetail } from '../api/trace.ts';
import { PipelineStrip } from './PipelineStrip.tsx';

export function statusClass(status: number): string {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 429) return 'warn';
  return 'bad';
}

/** One request's outcome: pipeline strip, answer (or error) and the numbers that matter. */
export function ResultCard({
  result,
  title,
  streaming = false,
}: {
  result: ChatResult;
  title?: string;
  streaming?: boolean;
}) {
  const limits = stageDetail(result.trace, 'limits');
  const provider = stageDetail(result.trace, 'provider');
  const gateway = result.timing.gw ?? result.timing.gateway ?? null;
  const upstream = result.timing.upstream ?? null;
  const hit = result.cache === 'hit' || result.cache === 'semantic';

  return (
    <article className="card result">
      <header className="card-head">
        <h3>{title ?? 'Result'}</h3>
        <span className={`pill ${statusClass(result.status)}`}>HTTP {result.status}</span>
      </header>
      <PipelineStrip
        key={result.requestId ?? 'trace'}
        trace={result.trace}
        status={result.status}
      />
      {result.error ? (
        <p className="answer error-text" role="alert">
          {result.error.message}
          {result.error.code ? <span className="muted"> ({result.error.code})</span> : null}
        </p>
      ) : (
        <p className="answer">{result.content || (streaming ? '…' : '(empty response)')}</p>
      )}
      {provider.fallback ? <p className="pill warn">Served by fallback provider</p> : null}
      <dl className="facts">
        <dt>Cache</dt>
        <dd>{result.cache ?? '—'}</dd>
        <dt>Provider</dt>
        <dd>{result.provider ?? '—'}</dd>
        <dt>Model</dt>
        <dd>{result.model ?? '—'}</dd>
        <dt>Latency</dt>
        <dd>{formatMs(result.clientMs)}</dd>
        <dt>Gateway</dt>
        <dd>{formatMs(gateway)}</dd>
        <dt>Upstream</dt>
        <dd>
          {upstream === null
            ? hit
              ? 'none (cached)'
              : result.status >= 400
                ? 'none'
                : '—'
            : formatMs(upstream)}
        </dd>
        <dt>Tokens</dt>
        <dd>
          {result.usage
            ? `${result.usage.prompt_tokens} in / ${result.usage.completion_tokens} out`
            : '—'}
        </dd>
        <dt>Cost</dt>
        <dd>
          {hit
            ? formatMicros(0)
            : limits.reserved_micros != null
              ? `≤ ${formatMicros(limits.reserved_micros)} reserved`
              : '—'}
        </dd>
        <dt>Rate limit</dt>
        <dd>
          {result.rateLimit.remaining !== null
            ? `${result.rateLimit.remaining}${result.rateLimit.limit ? ` / ${result.rateLimit.limit}` : ''} left`
            : '—'}
        </dd>
      </dl>
    </article>
  );
}
