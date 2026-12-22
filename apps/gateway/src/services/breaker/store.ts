/** Run counters and trip markers: Redis when it is connected, memory when it is not. */
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { getRedisClient } from '../redis.js';

export interface RunStore {
  /** Adds to a sliding window and returns the window's sum, this add included. */
  windowAdd(key: string, amount: number, windowSec: number): Promise<number>;
  /** Cumulative total; refreshes the TTL. */
  add(key: string, amount: number, ttlSec: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  setIfAbsent(key: string, value: string, ttlSec: number): Promise<boolean>;
  del(...keys: string[]): Promise<void>;
}

interface Entry {
  value: string;
  window?: Array<[number, number]>;
  expiresAt: number;
}

/** Per-process fallback. State is not shared between gateway instances and is lost on restart. */
export class MemoryRunStore implements RunStore {
  private readonly map = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now, private readonly maxKeys = 10_000) {}

  private live(key: string): Entry | undefined {
    const e = this.map.get(key);
    if (e && e.expiresAt <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e;
  }

  private put(key: string, e: Entry): void {
    this.map.delete(key); // re-insert so the oldest written key is evicted first
    this.map.set(key, e);
    while (this.map.size > this.maxKeys) this.map.delete(this.map.keys().next().value!);
  }

  async windowAdd(key: string, amount: number, windowSec: number): Promise<number> {
    const now = this.now();
    const window = (this.live(key)?.window ?? []).filter(([at]) => at > now - windowSec * 1000);
    window.push([now, amount]);
    this.put(key, { value: '', window, expiresAt: now + windowSec * 1000 });
    return window.reduce((sum, [, a]) => sum + a, 0);
  }

  async add(key: string, amount: number, ttlSec: number): Promise<number> {
    const total = Number(this.live(key)?.value ?? 0) + amount;
    this.put(key, { value: String(total), expiresAt: this.now() + ttlSec * 1000 });
    return total;
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSec: number): Promise<void> {
    this.put(key, { value, expiresAt: this.now() + ttlSec * 1000 });
  }

  async setIfAbsent(key: string, value: string, ttlSec: number): Promise<boolean> {
    // no await between the check and the write, so concurrent callers cannot both win
    if (this.live(key)) return false;
    this.put(key, { value, expiresAt: this.now() + ttlSec * 1000 });
    return true;
  }

  async del(...keys: string[]): Promise<void> {
    for (const k of keys) this.map.delete(k);
  }
}

/** Members are `<ms>:<uuid>:<amount>`, scored by time, so trim + add + sum is one atomic step. */
const WINDOW_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, tonumber(ARGV[1]) - tonumber(ARGV[3]) * 1000)
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
local sum = 0
for _, m in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  sum = sum + tonumber(string.match(m, '([^:]+)$'))
end
return tostring(sum)
`;

export class RedisRunStore implements RunStore {
  constructor(private readonly client: Redis, private readonly timeoutMs = 50) {}

  private within<T>(p: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis timed out')), this.timeoutMs);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  async windowAdd(key: string, amount: number, windowSec: number): Promise<number> {
    const now = Date.now();
    const out = await this.within(this.client.eval(WINDOW_SCRIPT, 1, key, String(now), `${now}:${randomUUID()}:${amount}`, String(windowSec)));
    return Number(out);
  }

  async add(key: string, amount: number, ttlSec: number): Promise<number> {
    const res = await this.within(this.client.multi().incrbyfloat(key, amount).expire(key, ttlSec).exec());
    return Number(res?.[0]?.[1] ?? 0);
  }

  get(key: string): Promise<string | null> {
    return this.within(this.client.get(key));
  }

  async set(key: string, value: string, ttlSec: number): Promise<void> {
    await this.within(this.client.set(key, value, 'EX', ttlSec));
  }

  async setIfAbsent(key: string, value: string, ttlSec: number): Promise<boolean> {
    return (await this.within(this.client.set(key, value, 'EX', ttlSec, 'NX'))) === 'OK';
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length) await this.within(this.client.del(...keys));
  }
}

const memory = new MemoryRunStore();

/** Chosen per call, so a Redis outage degrades to memory without a restart. */
export function defaultRunStore(): RunStore {
  const client = getRedisClient();
  return client ? new RedisRunStore(client) : memory;
}
