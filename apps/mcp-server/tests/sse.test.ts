import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { startSse } from '../src/transports/sse';

test('MCP SSE authenticates its stream and message requests', async (t) => {
  assert.throws(() => startSse(0, ''), /MCP_SSE_TOKEN/);
  const token = randomBytes(32).toString('base64url');
  const server = startSse(0, token);
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(address.address, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/sse`)).status, 401);
  assert.equal((await fetch(`${base}/messages`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${base}/sse`, { headers: { Authorization: 'Bearer wrong-token' } })).status, 401);

  const headers = { Authorization: `Bearer ${token}` };
  const stream = await fetch(`${base}/sse`, { headers });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = stream.body!.getReader();
  const { value } = await reader.read();
  const endpoint = new TextDecoder().decode(value).match(/data: (\/messages\?[^\r\n]+)/)?.[1];
  assert.ok(endpoint);
  assert.equal((await fetch(base + endpoint, { method: 'POST' })).status, 401);
  const message = await fetch(base + endpoint, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(message.status, 202);
  await reader.cancel();
});
