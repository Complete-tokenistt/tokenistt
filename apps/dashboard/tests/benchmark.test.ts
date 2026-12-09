import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { POST } from '../app/api/benchmark/run/route';
import { signJwt } from '../lib/auth';

test('benchmarks require a session and an explicit key for the configured gateway', async (t) => {
  process.env.AUTH_MODE = 'jwt';
  process.env.STRICT_AUTH = 'true';
  process.env.JWT_SECRET = 'test-only-signing-key-for-benchmarks';
  process.env.GATEWAY_URL = 'https://gateway.example.test';
  delete process.env.TOKENISTT_BASE_URL;
  process.env.TOKENISTT_API_KEY = 'deployment-fixture-key';

  const token = signJwt({ sub: 'fixture', orgId: '1', email: 'user@example.test', role: 'developer' });
  const body = { models: ['gpt-4o-mini'], prompts: [{ prompt: '2+2', expected: '4' }], apiKey: 'tenant-fixture-key' };
  function request(payload: object, authenticated = true) {
    return new NextRequest('http://dashboard.example.test/api/benchmark/run', {
      method: 'POST',
      headers: authenticated ? { authorization: `Bearer ${token}` } : {},
      body: JSON.stringify(payload),
    });
  }

  const outbound = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '4' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }, { headers: { 'x-tokenistt-cost': '0.004' } }));

  assert.equal((await POST(request(body, false))).status, 401);
  assert.equal((await POST(request({ ...body, apiKey: undefined }))).status, 400);
  assert.equal((await POST(request({ ...body, baseURL: 'https://other.example.test' }))).status, 400);
  assert.equal((await POST(request({ ...body, models: ['gpt-4o-mini', 'gpt-4o-mini'] }))).status, 400);
  assert.equal((await POST(request({ ...body, prompts: [{ prompt: 4, expected: '4' }] }))).status, 400);
  assert.equal(outbound.mock.callCount(), 0);

  const response = await POST(request(body));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.results[0].accuracy, 1);
  assert.equal(result.results[0].totalCost, 0.004);
  assert.equal(outbound.mock.callCount(), 1);
  const [url, options] = outbound.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(url.toString(), 'https://gateway.example.test/v1/chat/completions');
  assert.equal(options.redirect, 'error');
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer tenant-fixture-key');
});
