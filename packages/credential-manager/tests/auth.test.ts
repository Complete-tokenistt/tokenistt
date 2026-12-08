import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('credential management requires a configured service token', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tokenistt-credentials-'));
  const workingDirectory = process.cwd();
  process.chdir(directory);
  t.after(async () => {
    process.chdir(workingDirectory);
    await rm(directory, { recursive: true, force: true });
  });
  const token = randomBytes(32).toString('base64url');
  process.env.CRED_SERVICE_TOKEN = token;
  process.env.MASTER_KEY = randomBytes(32).toString('hex');
  process.env.CRED_BACKEND = 'local';
  const { app } = await import('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const credentials = '/v1/credentials';
  const storedKey = `${credentials}/test-org/openai`;
  assert.equal((await fetch(base + '/health')).status, 200);

  for (const [method, path] of [
    ['POST', credentials], ['GET', storedKey], ['GET', storedKey + '/versions'],
    ['POST', storedKey + '/rotate'], ['POST', credentials + '/test-org/rotate-root'], ['DELETE', storedKey],
  ]) {
    assert.equal((await fetch(base + path, { method })).status, 401);
  }
  assert.equal((await fetch(base + storedKey, { headers: { Authorization: 'Bearer invalid-token' } })).status, 401);
  const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const create = await fetch(base + credentials, {
    method: 'POST', headers, body: JSON.stringify({ orgId: 'test-org', provider: 'openai', apiKey: 'fixture-key' }),
  });
  assert.equal(create.status, 201);
  const read = await fetch(base + storedKey, { headers });
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'no-store');
  assert.equal((await read.json()).apiKey, 'fixture-key');
  assert.equal((await fetch(base + credentials + '/another-org/openai', { headers })).status, 404);
});
