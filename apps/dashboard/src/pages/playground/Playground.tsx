import { useState } from 'react';
import {
  listPlaygroundModels,
  playgroundChat,
  startPlaygroundSession,
} from '../../api/playground.ts';
import type { ChatResult } from '../../api/playground.ts';
import { ApiError } from '../../api/http.ts';
import { ResultCard } from '../../components/ResultCard.tsx';
import { Turnstile } from '../../components/Turnstile.tsx';
import { useAsync } from '../../hooks/useAsync.ts';
import {
  AutoScenario,
  BurstScenario,
  InjectionScenario,
  NearMissScenario,
  OutageScenario,
  ParaphraseScenario,
  PiiScenario,
} from './scenarios.tsx';

const ALIASES = ['gk/auto', 'gk/cheap', 'gk/fast', 'gk/smart'];

type Session = 'idle' | 'verifying' | 'ready' | 'error';

export function FreeForm({ ready, onExpired }: { ready: boolean; onExpired: () => void }) {
  // The model list needs the playground cookie, so (re)fetch whenever the session becomes ready.
  const models = useAsync(
    () => (ready ? listPlaygroundModels().catch(() => [] as string[]) : Promise.resolve([])),
    [ready],
  );
  const [model, setModel] = useState('gk/auto');
  const [temperature, setTemperature] = useState(0.2);
  const [stream, setStream] = useState(true);
  const [prompt, setPrompt] = useState('Explain what an LLM gateway does in two sentences.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ChatResult | null>(null);
  const [partial, setPartial] = useState('');

  const options = [...new Set([...ALIASES, ...(models.data ?? [])])];

  const submit = async () => {
    setBusy(true);
    setError(null);
    setPartial('');
    setResult(null);
    try {
      const res = await playgroundChat({
        model,
        prompt,
        temperature,
        stream,
        maxTokens: 256,
        onDelta: (t) => setPartial((p) => p + t),
      });
      if (res.status === 401 || res.status === 403) onExpired();
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <h2>Try it</h2>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="row">
          <label>
            Model
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              {options.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label>
            Temperature {temperature.toFixed(1)}
            <input
              type="range"
              min={0}
              max={1}
              step={0.1}
              value={temperature}
              onChange={(e) => setTemperature(Number(e.target.value))}
            />
          </label>
          <label className="check">
            <input type="checkbox" checked={stream} onChange={(e) => setStream(e.target.checked)} />
            Stream
          </label>
        </div>
        <label>
          Prompt
          <textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <div>
          <button type="submit" className="btn" disabled={!ready || busy || prompt.trim() === ''}>
            {busy ? 'Sending…' : 'Send'}
          </button>
        </div>
      </form>
      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      {busy && partial ? <p className="answer">{partial}</p> : null}
      {result ? <ResultCard result={result} /> : null}
    </section>
  );
}

export function PlaygroundPage() {
  const [session, setSession] = useState<Session>('idle');
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);

  const onToken = (token: string) => {
    setSession('verifying');
    setSessionError(null);
    startPlaygroundSession(token)
      .then(() => setSession('ready'))
      .catch((err: unknown) => {
        setSession('error');
        setSessionError(
          err instanceof ApiError && err.status === 404
            ? 'The playground is not enabled on this gateway.'
            : err instanceof Error
              ? err.message
              : 'Verification failed',
        );
        setResetKey((k) => k + 1);
      });
  };

  const onExpired = () => {
    setSession('idle');
    setSessionError('Session expired, please verify again.');
    setResetKey((k) => k + 1);
  };

  const ready = session === 'ready';

  return (
    <div className="page">
      <h1>Playground</h1>
      <p className="muted">
        Every request goes through the real gateway with a rate- and budget-limited demo key. The
        pipeline strip shows what each stage decided.
      </p>

      {!ready ? (
        <section className="card">
          <h2>Verify you are human</h2>
          <p className="muted small">
            A quick Cloudflare Turnstile check starts a 30-minute playground session.
          </p>
          <Turnstile onToken={onToken} onError={setSessionError} resetKey={resetKey} />
          {session === 'verifying' ? <p>Verifying…</p> : null}
          {sessionError ? (
            <p className="error-text" role="alert">
              {sessionError}
            </p>
          ) : null}
        </section>
      ) : (
        <p className="pill ok">Session active</p>
      )}

      <FreeForm ready={ready} onExpired={onExpired} />

      <h2>Scenarios</h2>
      <div className="stack">
        <ParaphraseScenario ready={ready} onExpired={onExpired} />
        <NearMissScenario ready={ready} onExpired={onExpired} />
        <BurstScenario ready={ready} onExpired={onExpired} />
        <PiiScenario ready={ready} onExpired={onExpired} />
        <InjectionScenario ready={ready} onExpired={onExpired} />
        <OutageScenario ready={ready} onExpired={onExpired} />
        <AutoScenario ready={ready} onExpired={onExpired} />
      </div>
    </div>
  );
}
