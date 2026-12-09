import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { fakeGateway, tempDir } from './helpers.js';

const cli = fileURLToPath(new URL('../bin/tokenistt.js', import.meta.url));
const key = 'tktt_live_first_run_fixture';

async function run(url: string, args: string[]) {
  const home = tempDir();
  try {
    return await new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, '--json', 'test-request', ...args], {
        cwd: home.dir,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TOKENISTT_CONFIG_DIR: join(home.dir, 'config'), TOKENISTT_API_URL: url, TOKENISTT_API_KEY: key },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (data) => { out += data; });
      child.stderr.on('data', (data) => { err += data; });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, out, err }));
    });
  } finally { home.cleanup(); }
}

it('lists models without inference and links a real test to its dashboard receipt', async () => {
  const gw = await fakeGateway({
    'GET /v1/model-connections': { json: { ollama: 'ready', options: [{ provider: 'ollama', model: 'ollama:tokenistt-nano-v1.1:latest', source: 'installed' }] } },
    'POST /v1/chat/completions': { json: {
      model: 'ollama:tokenistt-nano-v1.1:latest', provider: 'ollama',
      choices: [{ message: { content: 'Hello from your local model.' } }],
      usage: { prompt_tokens: 10, completion_tokens: 6 },
      _tokenistt: { request_id: 'receipt-123', cost_usd: 0, cost_status: 'COST_UNAVAILABLE', latency_ms: 42 },
    } },
  });
  try {
    const discover = await run(gw.url, ['--list']);
    assert.equal(discover.code, 0, discover.err);
    assert.equal(JSON.parse(discover.out).options[0].model, 'ollama:tokenistt-nano-v1.1:latest');
    assert.equal(gw.requests.length, 1);
    assert.equal(gw.requests[0]?.headers.authorization, `Bearer ${key}`);

    const routed = await run(gw.url, ['--model', 'ollama:tokenistt-nano-v1.1:latest', '--dashboard-url', 'http://localhost:3001']);
    assert.equal(routed.code, 0, routed.err);
    assert.equal(gw.requests.length, 2);
    const response = JSON.parse(routed.out);
    assert.equal(response.request_id, 'receipt-123');
    assert.equal(response.dashboard_url, 'http://localhost:3001/requests?request_id=receipt-123');
    assert.equal(response.cost_usd, null);
    assert.equal(response.latency_ms, 42);
    assert.equal(JSON.parse(gw.requests[1]!.body).max_tokens, 40);
    assert.doesNotMatch(routed.out, /tktt_live_/);
  } finally { await gw.close(); }
});

it('requires a model choice when only hosted catalog models are offered', async () => {
  const gw = await fakeGateway({
    'GET /v1/model-connections': { json: { ollama: 'not_configured', options: [{ model: 'openai:gpt-4o-mini', provider: 'openai', source: 'catalog' }] } },
  });
  try {
    const result = await run(gw.url, []);
    assert.equal(result.code, 2);
    assert.match(result.err, /Choose a model to test/);
    assert.equal(gw.requests.length, 1);
  } finally { await gw.close(); }
});
