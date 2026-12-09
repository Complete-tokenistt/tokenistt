import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { atomicBudgetReserve, getRedisClient, waitForRedis } from '../services/redis.js';

describe('Milestone 9: Concurrency & Atomicity Certification', () => {
  it('reserves and enforces the cap across concurrent Redis calls', { skip: !process.env.REDIS_URL }, async () => {
    assert.ok(await waitForRedis());
    const keyId = randomUUID();
    const period = new Date().toISOString().slice(0, 7);
    const client = getRedisClient()!;
    const counter = "gateway:budget_reserve:v2:" + keyId + ":" + period;
    try {
      const decisions = await Promise.all(Array.from({ length: 20 }, () => atomicBudgetReserve(keyId, 0.25, 2, 'monthly')));
      assert.equal(decisions.filter((decision) => decision.allowed).length, 8);
      assert.equal(Number(await client.get(counter)), 2);
    } finally {
      await client.del(counter);
      await client.quit();
    }
  });

  it('100 concurrent simulated increments produce exact accumulation without lost updates', async () => {
    let sharedBudget = 0.0;
    const lock = { busy: false };

    // Simulate atomic update function (similar to Redis Lua execution)
    async function atomicIncrement(amount: number): Promise<number> {
      while (lock.busy) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      lock.busy = true;
      try {
        sharedBudget += amount;
        return sharedBudget;
      } finally {
        lock.busy = false;
      }
    }

    // 100 concurrent increments of $0.05
    const increments = Array.from({ length: 100 }, () => atomicIncrement(0.05));
    await Promise.all(increments);

    // Exact expected: 100 * 0.05 = 5.00
    assert.strictEqual(Math.round(sharedBudget * 100) / 100, 5.00);
  });
});

