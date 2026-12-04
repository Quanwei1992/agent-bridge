import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../format.ts";

export interface PollingState<T> {
  readonly data: T | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  readonly refresh: () => void;
}

/**
 * Local polling hook: pauses while the tab is hidden, resumes on visibility,
 * and schedules the next run only after the previous one settles.
 */
export function usePolling<T>(load: () => Promise<T>, intervalMs: number): PollingState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const runNow = useRef<() => void>(() => undefined);

  const refresh = useCallback(() => {
    runNow.current();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (): void => {
      if (cancelled) return;
      timer = setTimeout(() => {
        void run();
      }, intervalMs);
    };

    const run = async (): Promise<void> => {
      if (document.visibilityState === "hidden") {
        schedule();
        return;
      }

      try {
        const value = await load();
        if (!cancelled) {
          setData(value);
          setError(undefined);
        }
      } catch (caught) {
        if (!cancelled) setError(errorMessage(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
      schedule();
    };

    runNow.current = () => {
      if (timer !== undefined) clearTimeout(timer);
      void run();
    };

    void run();

    const onVisibility = (): void => {
      if (document.visibilityState !== "visible") return;
      if (timer !== undefined) clearTimeout(timer);
      void run();
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      runNow.current = () => undefined;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, load]);

  return { data, error, loading, refresh };
}
