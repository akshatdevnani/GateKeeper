import { useEffect, useRef } from 'react';

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
// Cloudflare's documented always-passes test key; real deployments set VITE_TURNSTILE_SITE_KEY.
export const TURNSTILE_TEST_KEY = '1x00000000000000000000AA';

interface TurnstileApi {
  render: (
    el: HTMLElement,
    opts: {
      sitekey: string;
      callback: (token: string) => void;
      'expired-callback'?: () => void;
      'error-callback'?: () => void;
    },
  ) => string;
  remove: (id: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  scriptPromise ??= new Promise<void>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = SCRIPT_SRC;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => {
      scriptPromise = null;
      reject(new Error('Could not load the Turnstile script'));
    };
    document.head.appendChild(el);
  });
  return scriptPromise;
}

export function siteKey(): string {
  const configured = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined;
  if (configured) return configured;
  return import.meta.env.DEV ? TURNSTILE_TEST_KEY : '';
}

/** Cloudflare Turnstile widget. Remount (change `resetKey`) to get a fresh challenge. */
export function Turnstile({
  onToken,
  onError,
  resetKey = 0,
}: {
  onToken: (token: string) => void;
  onError?: (message: string) => void;
  resetKey?: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const key = siteKey();
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (!key || !host.current) return;
    const el = host.current;
    let widgetId: string | null = null;
    let cancelled = false;
    loadScript()
      .then(() => {
        if (cancelled || !window.turnstile) return;
        widgetId = window.turnstile.render(el, {
          sitekey: key,
          callback: (token) => onTokenRef.current(token),
          'error-callback': () => onErrorRef.current?.('Turnstile challenge failed'),
        });
      })
      .catch((err: unknown) => {
        onErrorRef.current?.(err instanceof Error ? err.message : 'Turnstile unavailable');
      });
    return () => {
      cancelled = true;
      if (widgetId && window.turnstile) window.turnstile.remove(widgetId);
    };
  }, [key, resetKey]);

  if (!key) {
    return <p className="muted small">Turnstile is not configured (VITE_TURNSTILE_SITE_KEY).</p>;
  }
  return <div ref={host} className="turnstile" />;
}
