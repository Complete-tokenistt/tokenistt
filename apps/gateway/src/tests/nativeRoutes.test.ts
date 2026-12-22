import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { Readable } from 'node:stream';
import { nativeRouter } from '../routes/native.js';
import { setMockLogger } from '../db/transactionLogger.js';

describe('native passthrough routes (/v1/messages, /v1/embeddings)', () => {
  let server: Server;
  let base: string;
  let originalPost: any;
  let logged: any[] = [];
  let upstreamCalls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
  const saved: Record<string, string | undefined> = {};

  before(async () => {
    for (const k of ['DATABASE_URL', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'GATEWAY_REQUIRE_AUTH']) {
      saved[k] = process.env[k];
    }
    delete process.env.DATABASE_URL; // open mode: no DB, auth/policy/budget are no-ops
    delete process.env.GATEWAY_REQUIRE_AUTH;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-gateway-key';
    process.env.OPENAI_API_KEY = 'sk-openai-gateway-key';
    process.env.ANTHROPIC_BASE_URL = 'https://anthropic.test';
    process.env.OPENAI_BASE_URL = 'https://openai.test/v1';
    const app = express();
    app.use(express.json());
    app.use('/v1', nativeRouter);
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  beforeEach(() => {
    originalPost = axios.post;
    logged = [];
    upstreamCalls = [];
    setMockLogger(async (tx: any) => { logged.push(tx); return 'id'; });
  });
  afterEach(() => { axios.post = originalPost; setMockLogger(null); });

  const mockUpstream = (impl: (url: string, body: any, cfg: any) => any) => {
    axios.post = (async (url: string, body: any, cfg: any) => {
      upstreamCalls.push({ url, body, headers: cfg?.headers ?? {} });
      return impl(url, body, cfg);
    }) as any;
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('/v1/messages forwards the body, swaps in the gateway key, returns upstream JSON and books cost', async () => {
    const upstreamBody = {
      id: 'msg_1', type: 'message', model: 'claude-3-5-sonnet-20241022', role: 'assistant', content: [{ type: 'text', text: 'hi' }],
      usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    mockUpstream(() => ({ status: 200, data: upstreamBody }));

    const res = await post('/v1/messages',
      { model: 'claude-3-5-sonnet-20241022', max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] },
      { 'x-api-key': 'tktt_live_clientkey', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31' });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), upstreamBody);
    assert.equal(res.headers.get('x-tokenistt-cost'), '18.000000'); // 1M x $3 + 1M x $15
    assert.equal(res.headers.get('x-tokenistt-cost-status'), 'ok');

    assert.equal(upstreamCalls[0].url, 'https://anthropic.test/v1/messages');
    assert.equal(upstreamCalls[0].headers['x-api-key'], 'sk-ant-gateway-key', "the client's virtual key must never reach the provider");
    assert.equal(upstreamCalls[0].headers['anthropic-beta'], 'prompt-caching-2024-07-31');

    assert.equal(logged.length, 1);
    assert.equal(logged[0].endpoint, '/v1/messages');
    assert.equal(logged[0].provider, 'anthropic');
    assert.equal(logged[0].costUsd, 18);
    assert.equal(logged[0].promptTokens, 1_000_000);
  });

  it('/v1/messages prices cache reads and writes separately from input', async () => {
    mockUpstream(() => ({ status: 200, data: {
      model: 'claude-3-5-sonnet-20241022',
      usage: { input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000 },
    } }));
    const res = await post('/v1/messages', { model: 'claude-3-5-sonnet-20241022', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }, { 'x-api-key': 'k' });
    assert.equal(res.status, 200);
    assert.equal(logged[0].cacheReadTokens, 1_000_000);
    assert.equal(logged[0].cacheCreationTokens, 200_000);
    assert.equal(logged[0].costUsd, 1.35); // 0.30 input + 0.30 cache read + 0.75 cache write
  });

  it('/v1/messages streams the SSE bytes unchanged and books usage from the events', async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-3-5-sonnet-20241022","usage":{"input_tokens":1000000,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":1000000}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    mockUpstream(() => ({ status: 200, data: Readable.from(events.map((e) => Buffer.from(e))) }));

    const res = await post('/v1/messages', { model: 'claude-3-5-sonnet-20241022', max_tokens: 5, stream: true, messages: [{ role: 'user', content: 'x' }] }, { 'x-api-key': 'k' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(await res.text(), events.join(''));

    await new Promise((r) => setTimeout(r, 50)); // the ledger write follows the stream end
    assert.equal(logged.length, 1);
    assert.equal(logged[0].promptTokens, 1_000_000);
    assert.equal(logged[0].completionTokens, 1_000_000);
    assert.equal(logged[0].costUsd, 18);
    assert.equal(logged[0].metadata.streamed, true);
  });

  it('/v1/messages books consumed usage once when the client disconnects mid-stream', async () => {
    const { PassThrough } = await import('node:stream');
    const upstream = new PassThrough();
    mockUpstream(() => ({ status: 200, data: upstream }));
    upstream.write('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-3-5-sonnet-20241022","usage":{"input_tokens":1000,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":1}}}\n\n');

    const controller = new AbortController();
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: JSON.stringify({ model: 'claude-3-5-sonnet-20241022', max_tokens: 5, stream: true, messages: [{ role: 'user', content: 'x' }] }),
    });
    const reader = res.body!.getReader();
    await reader.read(); // the message_start event arrived
    controller.abort();  // the client goes away; the upstream stream never ends on its own

    for (let i = 0; i < 50 && logged.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(logged.length, 1);
    assert.equal(logged[0].promptTokens, 1000);
    assert.equal(logged[0].status, 'success');
    assert.equal(logged[0].metadata.client_disconnected, true);
    assert.equal(upstream.destroyed, true);
  });

  it('/v1/messages passes an upstream error through with its status and logs an error row', async () => {
    const err = { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } };
    mockUpstream(() => ({ status: 429, data: err }));
    const res = await post('/v1/messages', { model: 'claude-3-5-sonnet-20241022', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }, { 'x-api-key': 'k' });
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), err);
    assert.equal(logged[0].status, 'error');
    assert.equal(logged[0].errorCode, 'UPSTREAM_429');
    assert.equal(logged[0].costUsd, 0);
  });

  it('/v1/messages marks an unpriced model COST_UNAVAILABLE instead of free', async () => {
    mockUpstream(() => ({ status: 200, data: { model: 'claude-haiku-5-5', usage: { input_tokens: 10, output_tokens: 5 } } }));
    const res = await post('/v1/messages', { model: 'claude-haiku-5-5', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }, { 'x-api-key': 'k' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-tokenistt-cost-status'), 'COST_UNAVAILABLE');
    assert.equal(logged[0].metadata.cost_status, 'COST_UNAVAILABLE');
  });

  it('/v1/messages rejects a missing model in Anthropic error format', async () => {
    const res = await post('/v1/messages', { max_tokens: 5, messages: [] }, { 'x-api-key': 'k' });
    assert.equal(res.status, 400);
    const j: any = await res.json();
    assert.equal(j.type, 'error');
    assert.equal(j.error.type, 'invalid_request_error');
    assert.equal(upstreamCalls.length, 0);
  });

  it('/v1/embeddings forwards to OpenAI and prices input tokens', async () => {
    const data = { object: 'list', data: [{ embedding: [0.1] }], model: 'text-embedding-3-small', usage: { prompt_tokens: 1_000_000, total_tokens: 1_000_000 } };
    mockUpstream(() => ({ status: 200, data }));
    const res = await post('/v1/embeddings', { model: 'text-embedding-3-small', input: 'hello' }, { authorization: 'Bearer tktt_live_x' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), data);
    assert.equal(upstreamCalls[0].url, 'https://openai.test/v1/embeddings');
    assert.equal(upstreamCalls[0].headers.authorization, 'Bearer sk-openai-gateway-key');
    assert.equal(res.headers.get('x-tokenistt-cost'), '0.020000');
    assert.equal(logged[0].endpoint, '/v1/embeddings');
    assert.equal(logged[0].completionTokens, 0);
    assert.equal(logged[0].costUsd, 0.02);
  });

  it('/v1/embeddings requires input', async () => {
    const res = await post('/v1/embeddings', { model: 'text-embedding-3-small' });
    assert.equal(res.status, 400);
    assert.equal(upstreamCalls.length, 0);
  });
});
