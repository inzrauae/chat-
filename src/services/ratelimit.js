/**
 * Fixed-window rate limiter with a pluggable store. The in-memory store is used for a single
 * node; set REDIS_URL to share counters across application servers (see createRedisStore).
 */
class MemoryStore {
  constructor() { this.m = new Map(); setInterval(() => this.sweep(), 60000).unref(); }
  async incr(key, windowMs) {
    const t = Date.now(); const e = this.m.get(key);
    if (!e || e.reset <= t) { const n = { count: 1, reset: t + windowMs }; this.m.set(key, n); return n; }
    e.count++; return e;
  }
  sweep() { const t = Date.now(); for (const [k, v] of this.m) if (v.reset <= t) this.m.delete(k); }
}

export function createRedisStore(client) {
  return {
    async incr(key, windowMs) {
      const count = await client.incr(key);
      if (count === 1) await client.pExpire(key, windowMs);
      const ttl = await client.pTTL(key);
      return { count, reset: Date.now() + Math.max(0, ttl) };
    },
  };
}

let store = new MemoryStore();
export const setRateLimitStore = (s) => { store = s; };

/** Returns { ok, remaining, reset }. limit null/undefined = unlimited. */
export async function hit(key, limit, windowMs = 60000) {
  if (limit === null || limit === undefined) return { ok: true, remaining: Infinity };
  const e = await store.incr(`rl:${key}`, windowMs);
  return { ok: e.count <= limit, remaining: Math.max(0, limit - e.count), reset: e.reset };
}
