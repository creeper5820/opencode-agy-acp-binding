export type Waited<T> = { kind: "done"; value: T } | { kind: "aborted" } | { kind: "timeout" };

export async function waitBounded<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs?: number,
): Promise<Waited<T>> {
  if (signal?.aborted) return { kind: "aborted" };

  return await new Promise<Waited<T>>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: "aborted" });
    };

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ kind: "timeout" });
      }, timeoutMs);
      timer.unref?.();
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ kind: "done", value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

const lockMaps = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Serializes execution steps for a single OpenCode session key.
 */
export async function lockSession(
  owner: object,
  key: string,
  signal?: AbortSignal,
): Promise<(() => void) | undefined> {
  if (signal?.aborted) return undefined;
  let map = lockMaps.get(owner);
  if (!map) {
    map = new Map();
    lockMaps.set(owner, map);
  }
  const previous = map.get(key) ?? Promise.resolve();
  let releaseSelf!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseSelf = resolve;
  });
  const tail = previous.then(() => current);
  map.set(key, tail);

  const waited = await waitBounded(previous, signal);
  if (waited.kind !== "done") {
    releaseSelf();
    if (map.get(key) === tail) map.delete(key);
    return undefined;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseSelf();
    if (map?.get(key) === tail) map.delete(key);
  };
}
