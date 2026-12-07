import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  getScreenCacheEpoch,
  notifyScreenCache,
  onScreenCacheClear,
  readScreenCache,
  subscribeScreenCache,
  touchScreenCache,
  writeScreenCache,
} from "./screenCache";

export interface CachePolicy {
  isFresh: (savedAt: number) => boolean;
  maxAgeMs?: number;
  revalidateOnFocus?: boolean;
  sessionOnly?: boolean;
}

export function freshFor(ms: number): (savedAt: number) => boolean {
  return (savedAt) => Date.now() - savedAt < ms;
}

const inFlight = new Map<string, Promise<void>>();
const failedKeys = new Set<string>();
const queuedKeys = new Set<string>();

onScreenCacheClear(() => {
  inFlight.clear();
  failedKeys.clear();
  queuedKeys.clear();
});

function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function revalidateResource<T>(
  key: string,
  load: () => Promise<T>,
  options: { force?: boolean; persist?: boolean; maxAgeMs?: number } = {},
): Promise<void> {
  const persist = options.persist ?? true;
  const epoch = getScreenCacheEpoch();
  const running = inFlight.get(key);
  if (running) {
    if (!options.force || queuedKeys.has(key)) return running;
    queuedKeys.add(key);
    return running.then(() => {
      queuedKeys.delete(key);
      if (getScreenCacheEpoch() !== epoch) return;
      return revalidateResource(key, load, {
        persist,
        maxAgeMs: options.maxAgeMs,
      });
    });
  }
  if (failedKeys.delete(key)) {
    notifyScreenCache(key);
  }
  const task = load()
    .then((data) => {
      if (getScreenCacheEpoch() !== epoch) return;
      const wasFailed = failedKeys.delete(key);
      const current = readScreenCache<T>(key);
      const comparable = current && (persist || current.sessionOnly);
      const wasExpired = Boolean(
        current &&
        options.maxAgeMs &&
        Date.now() - current.savedAt > options.maxAgeMs,
      );
      if (comparable && !wasExpired && sameData(current.data, data)) {
        touchScreenCache(key);
        if (wasFailed) notifyScreenCache(key);
        return;
      }
      writeScreenCache(key, data, { persist });
    })
    .catch(() => {
      if (getScreenCacheEpoch() !== epoch) return;
      if (failedKeys.has(key)) return;
      failedKeys.add(key);
      notifyScreenCache(key);
    })
    .finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
  inFlight.set(key, task);
  return task;
}

export function useCachedResource<T>(
  key: string,
  load: () => Promise<T>,
  policy: CachePolicy,
): { data: T | undefined; isLoading: boolean; isError: boolean } {
  const loadRef = useRef(load);
  loadRef.current = load;
  const policyRef = useRef(policy);
  policyRef.current = policy;

  const subscribe = useCallback(
    (listener: () => void) => subscribeScreenCache(key, listener),
    [key],
  );
  const entry = useSyncExternalStore(subscribe, () => readScreenCache<T>(key));
  const failed = useSyncExternalStore(subscribe, () => failedKeys.has(key));

  useEffect(() => {
    const check = () => {
      const { isFresh, sessionOnly, maxAgeMs } = policyRef.current;
      const current = readScreenCache(key);
      const usableNow =
        current &&
        (!sessionOnly || current.sessionOnly) &&
        (!maxAgeMs || Date.now() - current.savedAt <= maxAgeMs);
      if (!usableNow || !isFresh(current.savedAt)) {
        void revalidateResource(key, () => loadRef.current(), {
          persist: !sessionOnly,
          maxAgeMs,
        });
      }
    };
    check();
    if (!policyRef.current.revalidateOnFocus) return;
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [key]);

  const usable =
    entry &&
    (!policy.sessionOnly || entry.sessionOnly) &&
    (!policy.maxAgeMs || Date.now() - entry.savedAt <= policy.maxAgeMs)
      ? entry
      : undefined;
  return {
    data: usable?.data,
    isLoading: !usable && !failed,
    isError: !usable && failed,
  };
}
