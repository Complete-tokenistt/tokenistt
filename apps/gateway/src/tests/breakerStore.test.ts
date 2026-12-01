import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { MemoryRunStore, RedisRunStore, type RunStore } from '../services/breaker/store.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function suite(name: string, make: () => { store: RunStore; pass: (ms: number) => Promise<void> }, skip: boolean) {
  describe(`RunStore: ${name}`, { skip }, () => {
    const k = () => `breaker:test:${randomUUID()}`;

    it('sums a sliding window and forgets what left it', async () => {
      const { store, pass } = make();
      const key = k();
      assert.equal(await store.windowAdd(key, 1, 1), 1);
      assert.equal(await store.windowAdd(key, 1, 1), 2);
      await pass(1100);
      assert.equal(await store.windowAdd(key, 1, 1), 1);
    });

    it('sums weighted amounts', async () => {
      const { store } = make();
      const key = k();
      await store.windowAdd(key, 1500, 60);
      assert.equal(await store.windowAdd(key, 600, 60), 2100);
    });

    it('accumulates totals', async () => {
      const { store } = make();
      const key = k();
      await store.add(key, 0.5, 60);
      assert.equal(await store.add(key, 0.25, 60), 0.75);
    });

    it('lets exactly one of many concurrent writers claim a key', async () => {
      const { store } = make();
      const key = k();
      const claims = await Promise.all(Array.from({ length: 20 }, () => store.setIfAbsent(key, 'x', 60)));
      assert.equal(claims.filter(Boolean).length, 1);
    });

    it('expires, overwrites and deletes keys', async () => {
      const { store, pass } = make();
      const a = k(), b = k();
      await store.set(a, '1', 1);
      await store.set(b, '2', 60);
      assert.equal(await store.get(a), '1');
      await pass(1100);
      assert.equal(await store.get(a), null);
      await store.set(b, '3', 60);
      assert.equal(await store.get(b), '3');
      await store.del(b);
      assert.equal(await store.get(b), null);
    });
  });
}

let clock = 1_000_000;
suite('memory', () => ({ store: new MemoryRunStore(() => clock), pass: async (ms) => { clock += ms; } }), false);

describe('MemoryRunStore limits', () => {
  it('evicts the oldest key past its size limit', async () => {
    const store = new MemoryRunStore(Date.now, 2);
    await store.set('a', '1', 60);
    await store.set('b', '2', 60);
    await store.set('c', '3', 60);
    assert.equal(await store.get('a'), null);
    assert.equal(await store.get('c'), '3');
  });
});

const url = process.env.REDIS_URL;
let redis: Redis | undefined;
before(() => { if (url) redis = new Redis(url); });
after(async () => { await redis?.quit(); });
suite('redis', () => ({ store: new RedisRunStore(redis!, 2000), pass: sleep }), !url);

describe('RedisRunStore timeout', () => {
  it('rejects quickly when Redis does not answer', async () => {
    const hang = () => new Promise(() => {});
    const store = new RedisRunStore({ get: hang } as unknown as Redis, 50);
    const t = Date.now();
    await assert.rejects(store.get('x'), /timed out/);
    assert.ok(Date.now() - t < 200);
  });
});
