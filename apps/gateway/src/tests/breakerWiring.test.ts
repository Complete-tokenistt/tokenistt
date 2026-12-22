import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blockBody, observationFrom } from '../services/breaker/index.js';
import type { TransactionPayload } from '../db/transactionLogger.js';

const block = { action: 'block' as const, runId: 'r1', rule: 'tool_loop' as const, tripId: 'abc', reason: 'looped.' };
const payload = (over: Partial<TransactionPayload> = {}, run: string = 'r1'): TransactionPayload => ({
  auth: { organizationId: 3n, virtualKeyId: 9n, breakerRunId: run } as never,
  provider: 'anthropic', model: 'm', endpoint: '/v1/messages', requestId: 'q',
  promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 40,
  inputCostUsd: 0, outputCostUsd: 0, costUsd: 0.5, durationMs: 1, status: 'success', ...over,
});

describe('breaker wiring', () => {
  it('shapes the 403 body for each API flavor', () => {
    const error = { type: 'permission_error', code: 'circuit_open', trip_id: 'abc', rule: 'tool_loop', message: 'looped.' };
    assert.deepEqual(blockBody(block, 'openai'), { error });
    assert.deepEqual(blockBody(block, 'anthropic'), { type: 'error', error });
  });

  it('ignores rows without a run, and rows the gateway answered itself', () => {
    assert.equal(observationFrom(payload({}, '')), null);
    assert.equal(observationFrom(payload({ provider: 'governance' })), null);
    assert.equal(observationFrom(payload({ provider: 'cache' })), null);
    assert.equal(observationFrom(payload({ provider: 'breaker', status: 'error', errorCode: 'circuit_open' })), null);
  });

  it('counts fresh tokens without cache reads', () => {
    // the native Anthropic input count already leaves cache reads out
    assert.equal(observationFrom(payload())?.freshTokens, 120);
    // the chat completions prompt count includes them
    assert.equal(observationFrom(payload({ endpoint: '/v1/chat/completions' }))?.freshTokens, 80);
  });

  it('marks provider rate limits and overload as temporary', () => {
    for (const code of ['UPSTREAM_429', 'UPSTREAM_529', 'UPSTREAM_502', 'UPSTREAM_503', 'UPSTREAM_504']) {
      assert.equal(observationFrom(payload({ status: 'error', errorCode: code }))?.transient, true, code);
    }
    assert.equal(observationFrom(payload({ status: 'error', errorCode: 'UPSTREAM_400' }))?.transient, false);
  });

  it('carries cost, pricing completeness and failure', () => {
    const o = observationFrom(payload());
    assert.deepEqual([o?.orgId, o?.keyId, o?.runId, o?.costUsd, o?.priced, o?.failed], ['3', '9', 'r1', 0.5, true, false]);
    assert.equal(observationFrom(payload({ costStatus: 'COST_UNAVAILABLE' }))?.priced, false);
    assert.equal(observationFrom(payload({ metadata: { cost_status: 'COST_UNAVAILABLE' } }))?.priced, false);
    assert.equal(observationFrom(payload({ status: 'error' }))?.failed, true);
  });
});
