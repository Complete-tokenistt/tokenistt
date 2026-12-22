import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizeInBrowser, checkBrowserLogin } from '../src/services/browser-auth.js';
import { fakeGateway, runCli, tempDir } from './helpers.js';

test('browser login checks that the dashboard belongs to the selected gateway', async () => {
  const gateway = await fakeGateway({ 'GET /health': { json: { status: 'healthy' } } });
  const dashboard = await fakeGateway({
    'GET /api/cli/connection': { json: { protocol: 'tokenistt-cli-loopback-v1', gateway: gateway.url } },
    'GET /health': { json: { status: 'healthy' } },
  });
  try {
    await checkBrowserLogin(gateway.url, new URL(dashboard.url));
    await assert.rejects(checkBrowserLogin(dashboard.url, new URL(dashboard.url)), /different gateway/);
    await assert.rejects(checkBrowserLogin(gateway.url, new URL(gateway.url)), /does not support browser login/);
  } finally {
    await Promise.all([gateway.close(), dashboard.close()]);
  }
});

test('browser callback rejects another origin or state before accepting an approval', async () => {
  const origin = 'http://localhost:3001';
  const gateway = 'http://localhost:3000';
  let issued = '';
  let show!: (url: string) => void;
  const link = new Promise<string>(resolve => { show = resolve; });
  const login = authorizeInBrowser(gateway, new URL(origin), show, async key => { issued = key; }, false);
  const url = new URL(await link);
  const callback = `http://127.0.0.1:${url.searchParams.get('port')}/tokenistt/callback`;
  const state = url.searchParams.get('state')!;
  const post = (from: string, challenge: string) => fetch(callback, {
    method: 'POST', headers: { Origin: from }, body: new URLSearchParams({
      gateway, state: challenge, key: 'tktt_live_fixture',
    }),
  });
  try {
    assert.equal((await post('http://localhost:3002', state)).status, 403);
    assert.equal((await post(origin, 'incorrect-state')).status, 400);
    assert.equal(issued, '');
  } finally {
    assert.equal((await post(origin, state)).status, 200);
    await login;
  }
  assert.equal(issued, 'tktt_live_fixture');
});

test('the agent setup prompt works outside a Git repository', () => {
  const fresh = tempDir();
  try {
    const result = runCli(fresh.dir, ['--json', 'setup', '--agent-prompt']);
    assert.equal(result.code, 0, result.err);
    assert.match(JSON.parse(result.out).prompt, /docker compose up --build -d/);
  } finally {
    fresh.cleanup();
  }
});
