import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { atomicBudgetReserve, adjustBudgetReservation, getRedisClient, waitForRedis } from '../services/redis.js';
import { checkSlidingWindowRateLimit } from '../services/redisRateLimiter.js';
import { randomUUID } from 'node:crypto';

describe('Redis Cache & Rate Limiting Test Suite', () => {
  let isRedisAvailable = false;

  before(async () => {
    // Attempt to verify Redis client connection
    const client = getRedisClient();
    if (client) {
      try {
        await client.ping();
        isRedisAvailable = true;
        console.log('[Test Setup] Redis is running, enabling full integration tests.');
      } catch (err) {
        console.warn('[Test Setup] Redis is down. Integration tests will verify graceful fail-open behaviors.');
      }
    } else {
      console.warn('[Test Setup] Redis client not initialized. Integration tests will verify graceful fail-open behaviors.');
    }
  });

  after(async () => {
    const client = getRedisClient();
    if (client && isRedisAvailable) {
      await client.quit();
    }
  });

  it('reconciles actual cost with a budget reservation keyed by identifier', { skip: !process.env.REDIS_URL }, async () => {
    assert.ok(await waitForRedis());
    isRedisAvailable = true;
    const keyId = randomUUID();
    const period = new Date().toISOString().slice(0, 7);
    const client = getRedisClient()!;
    const counter = "gateway:budget_reserve:v2:" + keyId + ":" + period;
    try {
      assert.equal((await atomicBudgetReserve(keyId, 0.25, 2, 'monthly', 0.5)).allowed, true);
      await adjustBudgetReservation(keyId, 0.25, 0.75, 'monthly');
      assert.equal(Number(await client.get(counter)), 1.25);
    } finally {
      await client.del(counter);
    }
  });

  describe('Lua-Based Sliding Window Rate Limiter', () => {
    it('counts requests in the same millisecond and resets when the window expires', async (t) => {
      const keyId = BigInt(998877);
      const limit = 5;
      const windowSeconds = 2;

      if (isRedisAvailable) {
        // Clean up any existing state first
        const client = getRedisClient()!;
        await client.del(`gateway:ratelimit:sliding:${keyId.toString()}`);

        const timestamp = Date.now();
        const clock = t.mock.method(Date, 'now', () => timestamp);
        try {
          for (let i = 0; i < limit; i++) {
            const status = await checkSlidingWindowRateLimit(keyId, limit, windowSeconds);
            assert.strictEqual(status.allowed, true, `Request ${i + 1} should be allowed`);
            assert.strictEqual(status.remaining, limit - (i + 1));
          }
          const statusExceeded = await checkSlidingWindowRateLimit(keyId, limit, windowSeconds);
          assert.strictEqual(statusExceeded.allowed, false, '6th request should be rate-limited');
          assert.strictEqual(statusExceeded.remaining, 0, 'Remaining requests should be 0');
        } finally {
          clock.mock.restore();
        }

        // Wait for the window to reset
        console.log('Waiting for rate-limit window to expire...');
        await new Promise((resolve) => setTimeout(resolve, (windowSeconds * 1000) + 100));

        // Request after window reset should be allowed
        const statusAfterReset = await checkSlidingWindowRateLimit(keyId, limit, windowSeconds);
        assert.strictEqual(statusAfterReset.allowed, true, 'Request after window expiration should be allowed');
        assert.strictEqual(statusAfterReset.remaining, limit - 1);
      } else {
        // Fail open behavior
        const status = await checkSlidingWindowRateLimit(keyId, limit, windowSeconds);
        assert.strictEqual(status.allowed, true, 'Should fail-open when Redis is down');
        assert.strictEqual(status.remaining, limit);
      }
    });
  });
});
