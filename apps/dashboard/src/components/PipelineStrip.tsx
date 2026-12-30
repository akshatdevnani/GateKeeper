import { buildStrip } from '../api/trace.ts';
import type { Trace } from '../api/trace.ts';
import { formatMs } from '../lib/format.ts';
import type { CSSProperties } from 'react';

const LABELS: Record<string, string> = {
  auth: 'Auth',
  limits: 'Limits',
  guardrails: 'Guardrails',
  cache: 'Cache',
  route: 'Route',
  provider: 'Provider',
  output: 'Output',
};

/** The seven pipeline stages as a strip; each lights up in order via a CSS animation delay. */
export function PipelineStrip({ trace, status }: { trace: Trace | null; status: number }) {
  if (!trace) {
    return <p className="muted small">No trace returned (the demo key must have debug_trace).</p>;
  }
  const steps = buildStrip(trace, status);
  return (
    <ol className="pipeline" aria-label="Pipeline stages">
      {steps.map((step, i) => (
        <li
          key={step.name}
          className={`stage stage-${step.state}`}
          data-state={step.state}
          data-stage={step.name}
          style={{ '--i': i } as CSSProperties}
        >
          <span className="stage-name">{LABELS[step.name]}</span>
          <span className="stage-ms">
            {step.ms !== null
              ? formatMs(step.ms)
              : step.state === 'truncated'
                ? 'truncated'
                : 'skipped'}
          </span>
          <span className="stage-summary">{step.summary}</span>
        </li>
      ))}
    </ol>
  );
}
