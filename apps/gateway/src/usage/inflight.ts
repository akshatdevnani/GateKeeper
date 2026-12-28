/**
 * Counts authenticated chat requests whose usage row has not been queued yet, so shutdown can
 * wait for them before the usage writer closes. A response can finish (and the HTTP server drain)
 * while the handler is still finishing its bookkeeping.
 */
export interface InflightTracker {
  /** Registers one request; the returned function releases it (idempotent). */
  begin(): () => void;
  size(): number;
  /** Resolves true when nothing is in flight, or false after `timeoutMs`. */
  drain(timeoutMs: number): Promise<boolean>;
}

export function createInflightTracker(): InflightTracker {
  let count = 0;
  const waiters = new Set<() => void>();
  const notify = (): void => {
    if (count > 0) return;
    for (const wake of [...waiters]) wake();
  };
  return {
    begin() {
      count++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        count--;
        notify();
      };
    },
    size: () => count,
    drain(timeoutMs) {
      if (count === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(wake);
          resolve(false);
        }, timeoutMs);
        const wake = (): void => {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve(true);
        };
        waiters.add(wake);
      });
    },
  };
}
