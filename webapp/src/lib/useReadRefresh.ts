import { useCallback, useEffect, useRef } from "react";
import { createReadRefresh } from "./readRefresh";
import { reportConnectivityError, reportConnectivityRestored } from "./networkStatus";

export function useReadRefresh<T>(
  read: (signal: AbortSignal) => Promise<T>,
  apply: (data: T) => void,
  fail: (error: unknown) => void,
  busy: (active: boolean) => void,
) {
  const callbacks = useRef({ read, apply, fail, busy });
  callbacks.current = { read, apply, fail, busy };
  const queue = useRef<ReturnType<typeof createReadRefresh> | null>(null);

  useEffect(() => {
    const current = createReadRefresh(async signal => {
      // Keep a response paired with the handlers that issued its request.
      // A tab change can replace callbacks.current before this read completes.
      const request = callbacks.current;
      if (navigator.onLine === false) { request.busy(false); return; }
      request.busy(true);
      try {
        const data = await request.read(signal);
        if (!signal.aborted) {
          request.apply(data);
          reportConnectivityRestored();
        }
      } catch (error) {
        if (!signal.aborted) {
          reportConnectivityError(error);
          request.fail(error);
        }
      } finally {
        if (!signal.aborted) request.busy(false);
      }
    });
    queue.current = current;
    void current.refresh();
    const retryWhenOnline = () => { void current.refresh(); };
    window.addEventListener("online", retryWhenOnline);
    window.addEventListener("kiyometa-resume", retryWhenOnline);
    window.addEventListener("kiyometa-retry-reads", retryWhenOnline);
    return () => {
      current.dispose();
      window.removeEventListener("online", retryWhenOnline);
      window.removeEventListener("kiyometa-resume", retryWhenOnline);
      window.removeEventListener("kiyometa-retry-reads", retryWhenOnline);
      if (queue.current === current) queue.current = null;
    };
  }, []);

  return useCallback(() => queue.current?.refresh() ?? Promise.resolve(), []);
}
