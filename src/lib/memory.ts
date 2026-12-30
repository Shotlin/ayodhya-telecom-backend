// Fast limits and a small cache kept in this process: for things asked too often to count in the database.

/** True while `key` has been seen at most `max` times in the current window. */
export function makeLimiter(windowMs = 60_000, maxKeys = 20_000) {
  let start = Date.now();
  let hits = new Map<string, number>();
  return (key: string, max: number): boolean => {
    const now = Date.now();
    if (now - start >= windowMs || hits.size > maxKeys) {
      start = now;
      hits = new Map();
    }
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return n <= max;
  };
}

/** Least recently used goes first; bounded by bytes so tiles cannot fill the machine. */
export function makeCache<T>(maxBytes: number) {
  const items = new Map<string, { value: T; bytes: number; until: number }>();
  let used = 0;
  const drop = (k: string) => {
    used -= items.get(k)?.bytes ?? 0;
    items.delete(k);
  };
  return {
    get(key: string): T | undefined {
      const hit = items.get(key);
      if (!hit) return;
      items.delete(key);
      if (hit.until < Date.now()) {
        used -= hit.bytes;
        return;
      }
      items.set(key, hit);
      return hit.value;
    },
    set(key: string, value: T, bytes: number, seconds: number) {
      if (bytes > maxBytes / 4) return;
      drop(key);
      items.set(key, { value, bytes, until: Date.now() + seconds * 1000 });
      used += bytes;
      for (const k of items.keys()) {
        if (used <= maxBytes) break;
        drop(k);
      }
    },
    clear() {
      items.clear();
      used = 0;
    },
  };
}
