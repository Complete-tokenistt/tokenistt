#!/usr/bin/env node
/**
 * End-to-end check of the running gateway (no real providers needed).
 *
 *   DATABASE_URL=postgres://tokenistt:tokenistt@localhost:5433/tokenistt \
 *   REDIS_URL=redis://localhost:6380 npm run test:e2e -w apps/gateway
 *
 * Boots the server with MOCK_PROVIDER=1, then drives it over HTTP: key creation, billing,
 * request history, response cache, approval policy, routing + failover, BYOK key failover,
 * budget enforcement, attribution, batch, OpenAPI and the audit trail.
 */
import { spawn } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import http from 'node:http';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const PORT = process.env.E2E_PORT || '3555';
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_SECRET = 'e2e-admin-secret-0123456789abcdef0123456789';
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(2); }

// Fixture provider for the native passthrough endpoints (/v1/messages, /v1/embeddings).
const fixtureSeen = [];
const fixture = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => (raw += c));
  req.on('end', () => {
    let body = {}; try { body = JSON.parse(raw); } catch { /* ignore */ }
    fixtureSeen.push({ url: req.url, key: req.headers['x-api-key'] || req.headers.authorization, body });
    if (req.url === '/v1/messages' && body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-3-5-sonnet-20241022","usage":{"input_tokens":2000,"output_tokens":1}}}\n\n');
      res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":1000}}\n\n');
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    } else if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_e2e', type: 'message', model: 'claude-3-5-sonnet-20241022', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 500 } }));
    } else if (req.url === '/openai/embeddings') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ embedding: [0.1, 0.2] }], model: 'text-embedding-3-small', usage: { prompt_tokens: 2000, total_tokens: 2000 } }));
    } else { res.writeHead(404); res.end('{}'); }
  });
});
await new Promise(r => fixture.listen(0, '127.0.0.1', r));
const FIXTURE = `http://127.0.0.1:${fixture.address().port}`;

const env = {
  ...process.env,
  ANTHROPIC_API_KEY: 'sk-ant-e2e-fixture', ANTHROPIC_BASE_URL: FIXTURE,
  OPENAI_API_KEY: 'sk-openai-e2e-fixture', OPENAI_BASE_URL: `${FIXTURE}/openai`,
  PORT, MOCK_PROVIDER: '1', DEFAULT_PROVIDER: 'mock', ADMIN_SECRET,
  MASTER_KEY: 'e2e-master-key-0123456789abcdef0123456789abcdef',
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6380',
  TX_QUEUE_FILE: join(root, `e2e_queue_${PORT}.jsonl`), AUDIT_QUEUE_FILE: join(root, `e2e_audit_${PORT}.jsonl`),
  NODE_ENV: 'development',
};

const results = [];
// Failure details can echo response bodies that carry a one-time virtual key: mask keys before logging.
const redact = value => String(value ?? '').replace(/tktt_live_[A-Za-z0-9_]+/g, 'tktt_live_***');
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? '  ✔' : '  ✖'} ${name}${ok ? '' : `  → ${redact(detail)}`}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', d => (serverLog += d));
server.stderr.on('data', d => (serverLog += d));

const pool = new pg.Pool({ connectionString: DATABASE_URL });
let orgId;

async function admin(method, path, body, query = '', scope = orgId) {
  const sep = path.includes('?') || query ? '&' : '?';
  const r = await fetch(`${BASE}/v1/admin${path}${query}${sep}organization_id=${scope}`, {
    method, headers: { 'content-type': 'application/json', 'x-admin-secret': ADMIN_SECRET }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
}
async function chat(token, body, headers = {}) {
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body),
  });
  let json; try { json = await r.json(); } catch { json = null; }
  return { status: r.status, json, headers: r.headers };
}
const msg = content => [{ role: 'user', content }];

async function waitHealthy() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return true; } catch { /* starting */ }
    if (server.exitCode !== null) return false;
    await sleep(250);
  }
  return false;
}

async function main() {
  console.log('Booting gateway…');
  if (!(await waitHealthy())) { console.error(serverLog.slice(-2000)); throw new Error('gateway did not become healthy'); }

  const sfx = randomUUID().slice(0, 8);
  orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1,$2) RETURNING id::text`, [`E2E ${sfx}`, `e2e-${sfx}`])).rows[0].id;
  const ws = (await pool.query(`INSERT INTO workspaces (organization_id, name, cost_center) VALUES ($1,'E2E','CC-E2E') RETURNING id::text`, [orgId])).rows[0].id;

  console.log('\nKeys & billing');
  const keyRes = await admin('POST', '/keys', { name: 'e2e-key', workspace_id: ws, budgetCapUsd: 50 });
  check('POST /v1/admin/keys returns a one-time token', keyRes.status === 201 && /^tktt_live_/.test(keyRes.json?.token ?? ''), keyRes.text);
  const token = keyRes.json.token;
  const vkInternal = (await pool.query(`SELECT id::text FROM virtual_keys WHERE public_id::text = $1`, [keyRes.json.id])).rows[0].id;

  const bad = await chat('tktt_live_wrong_wrong_wrong', { model: 'mock:echo', messages: msg('x') });
  check('invalid key is rejected with 401', bad.status === 401, `status ${bad.status}`);

  const modelConnections = await fetch(`${BASE}/v1/model-connections`, { headers: { authorization: `Bearer ${token}` } });
  const connectionOptions = await modelConnections.json();
  check('model connections show the mock model for a valid key', modelConnections.status === 200
    && connectionOptions.options?.some(option => option.model === 'mock:echo' && option.source === 'mock'));
  const modelConnectionsBad = await fetch(`${BASE}/v1/model-connections`, { headers: { authorization: 'Bearer tktt_live_wrong_wrong_wrong' } });
  check('model connections require a valid key', modelConnectionsBad.status === 401);
  check('model connections apply a rate limit before key lookup', !!modelConnectionsBad.headers.get('ratelimit'));

  const ok = await chat(token, { model: 'mock:echo', messages: msg('hello e2e') }, { 'x-tokenistt-feature': 'search', 'x-tokenistt-repo': 'acme/api' });
  check('chat completion succeeds through the pipeline', ok.status === 200 && ok.json?.choices?.[0]?.message?.content?.includes('hello e2e'), JSON.stringify(ok.json)?.slice(0, 200));
  check('cost headers present and > 0', Number(ok.headers.get('x-tokenistt-cost')) > 0, ok.headers.get('x-tokenistt-cost'));
  await sleep(500);
  const row = (await pool.query(`SELECT cost_usd::float AS c, provider, feature, repo FROM transactions WHERE organization_id = $1 ORDER BY id DESC LIMIT 1`, [orgId])).rows[0];
  check('transaction logged with cost + attribution', row && row.c > 0 && row.feature === 'search' && row.repo === 'acme/api', JSON.stringify(row));
  const requestId = ok.headers.get('x-tokenistt-request-id');
  const receipt = await admin('GET', `/requests?request_id=${encodeURIComponent(requestId)}`);
  check('request history resolves a single matching receipt', !!requestId && receipt.status === 200 && receipt.json?.data?.length === 1 && receipt.json.data[0].request_id === requestId);
  const missingReceipt = await admin('GET', `/requests?request_id=${randomUUID()}`);
  check('request history returns no match for an unrelated receipt ID', missingReceipt.status === 200 && missingReceipt.json?.data?.length === 0);

  const logs = await (await fetch(`${BASE}/v1/logs?limit=5`, { headers: { authorization: `Bearer ${token}` } })).json();
  check('GET /v1/logs returns the key’s history', logs.data?.length >= 1 && logs.data[0].model === 'echo' || logs.data?.[0]?.model?.includes('echo'), JSON.stringify(logs).slice(0, 200));

  console.log('\nCache, batch, docs');
  const q = { model: 'mock:echo', temperature: 0, messages: msg('cache me') };
  const c1 = await chat(token, q, { 'x-tokenistt-cache': 'true' });
  const c2 = await chat(token, q, { 'x-tokenistt-cache': 'true' });
  check('response cache: MISS then HIT at zero cost', c1.headers.get('x-tokenistt-cache') === 'MISS' && c2.headers.get('x-tokenistt-cache') === 'HIT' && c2.headers.get('x-tokenistt-cost') === '0.000000',
    `${c1.headers.get('x-tokenistt-cache')}/${c2.headers.get('x-tokenistt-cache')}`);
  const batch = await (await fetch(`${BASE}/v1/batch/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ requests: [{ model: 'mock:echo', messages: msg('b1') }, { model: 'mock:echo', messages: msg('b2') }] }),
  })).json();
  check('batch endpoint runs each item through the pipeline', batch.results?.length === 2 && batch.results.every(r => r.status === 200), JSON.stringify(batch).slice(0, 200));
  const spec = await (await fetch(`${BASE}/v1/openapi.json`)).json();
  check('OpenAPI document is served', spec.openapi === '3.1.0' && !!spec.paths['/v1/chat/completions']);

  console.log('\nStreaming');
  async function stream(body, headers = {}) {
    const r = await fetch(`${BASE}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify({ ...body, stream: true }) });
    const raw = await r.text();
    const events = raw.split('\n\n').filter(Boolean);
    const chunks = events.filter(e => e !== 'data: [DONE]').map(e => JSON.parse(e.slice(6)));
    return { status: r.status, type: r.headers.get('content-type'), done: events.at(-1) === 'data: [DONE]', text: chunks.map(c => c.choices?.[0]?.delta?.content ?? '').join('') };
  }
  const st = await stream({ model: 'mock:echo', messages: msg('stream me') });
  check('stream: SSE ends with [DONE] and carries the reply', st.status === 200 && /event-stream/.test(st.type) && st.done && st.text === 'mock reply: stream me', JSON.stringify(st));
  console.log('Customer journey');
  const visitor = randomUUID();
  const secondDevice = randomUUID();
  const prospect = randomUUID();
  const session = randomUUID();
  const lead = randomUUID();
  const customer = randomUUID();
  const tags = id => ({ 'x-tokenistt-visitor': id, 'x-tokenistt-session': session });
  const event = async (path, body, key = token) => {
    const response = await fetch(`${BASE}/v1/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  };
  const link = (kind, from_id, to_id, key) => event('journey/link', { kind, from_id, to_id }, key);
  const report = (path, scope = orgId) => admin('GET', '/journey/' + path, undefined, '', scope);
  const ledger = () => pool.query(
    "SELECT to_jsonb(t) AS row FROM transactions t WHERE organization_id = $1 AND metadata->>'visitor' IS NOT NULL ORDER BY id", [orgId],
  ).then(result => result.rows);
  const streamed = await stream({ model: 'mock:echo', messages: msg('first device') }, tags(visitor));
  check('journey stream completes', streamed.done);
  await chat(token, { model: 'mock:echo', messages: msg('second device') }, tags(secondDevice));
  await chat(token, { model: 'mock:echo', messages: msg('topic classification') }, { ...tags(visitor), 'x-tokenistt-feature': 'topic-classifier' });
  const ingested = await event('ingest/events', { schema_version: 1, events: [{
    event_id: randomUUID(), occurred_at: new Date().toISOString(), provider: 'openai', model: 'missing-price',
    input_tokens: 42, output_tokens: 10, attribution: { visitor: prospect, session: randomUUID(), environment: 'simulated' },
  }, {
    event_id: randomUUID(), occurred_at: new Date().toISOString(), provider: 'openai', model: 'gpt-4o-mini',
    input_tokens: 5000, output_tokens: 500, attribution: { visitor: prospect, session: randomUUID(), environment: 'simulated' },
  }] });
  check('journey ingest accepts visitor', ingested.json.accepted === 2, JSON.stringify(ingested));
  for (let attempt = 0; attempt < 20 && (await ledger()).length !== 5; attempt++) await sleep(100);
  const before = await ledger();
  check('streaming preserves visitor and session tags', before.some(({ row }) => row.metadata.visitor === visitor && row.metadata.session === session));
  const anonymous = await report('summary');
  check('journey summary shows no cost per outcome at zero conversions',
    anonymous.json?.data?.visitors === 3 && anonymous.json.data.cost_per_lead === null
    && anonymous.json.data.cost_per_customer === null && anonymous.json.data.unpriced === 1,
    anonymous.text);
  const tagged = await event('journey/topic', { session_id: session, topic: 'features' });
  check('latest conversation topic replaces previous label', tagged.status === 200
    && (await event('journey/topic', { session_id: session, topic: 'pricing' })).status === 200);
  check('first device links to a lead', (await link('visitor_lead', visitor, lead)).status === 201);
  check('identical link is idempotent', (await link('visitor_lead', visitor, lead)).status === 200);
  check('second device links to the same lead', (await link('visitor_lead', secondDevice, lead)).status === 201);
  check('conflicting link cannot overwrite the first link', (await link('visitor_lead', visitor, randomUUID())).status === 409);
  check('lead links to a customer', (await link('lead_customer', lead, customer)).status === 201);

  const funnel = await report('summary');
  const totals = funnel.json?.data;
  const chatSpend = before.reduce((sum, { row }) => sum + (row.feature === 'topic-classifier' ? 0 : Number(row.cost_usd)), 0);
  check('cost per outcome includes unconverted visitors and excludes classifier overhead',
    totals?.leads === 1 && totals.customers === 1 && Math.abs(totals.cost_per_customer - chatSpend) < 1e-10
    && totals.cost_per_lead === totals.cost_per_customer && totals.classifier_cost > 0
    && totals.waste_share > 0 && totals.includes_simulated,
    funnel.text);
  const live = await report('summary?live_only=true');
  check('live-only skips simulated traffic', live.json?.data?.visitors === 2 && !live.json.data.includes_simulated);
  const people = await report('people');
  const stitched = people.json?.data?.find(row => row.id === 'customer.' + customer);
  const direct = before.reduce((sum, { row }) => sum + (row.metadata.visitor === prospect ? 0 : Number(row.cost_usd)), 0);
  check('earlier calls from both devices follow the customer', stitched?.visitors === 2 && Math.abs(stitched.cost - direct) < 1e-10, people.text);
  const timeline = await report('people/customer.' + customer);
  check('customer timeline includes historical calls and conversion events',
    timeline.json?.data?.filter(row => row.kind === 'call').length === 3
    && timeline.json.data.filter(row => row.kind === 'lead').length === 2
    && timeline.json.data.filter(row => row.kind === 'customer').length === 1, timeline.text);
  const topics = await report('topics');
  check('topic report counts conversations and linked outcomes', topics.json?.data?.some(
    row => row.topic === 'pricing' && row.conversations === 1 && row.leads === 1 && row.customers === 1), topics.text);
  check('linking leaves original transaction rows unchanged', JSON.stringify(before) === JSON.stringify(await ledger()));

  const other = (await pool.query("INSERT INTO organizations (name, slug) VALUES ('Journey isolation', $1) RETURNING id::text", ['journey-' + randomUUID()])).rows[0].id;
  try {
    const otherWorkspace = (await pool.query("INSERT INTO workspaces (organization_id, name, cost_center) VALUES ($1, 'other', 'other') RETURNING id::text", [other])).rows[0].id;
    const secondKey = await admin('POST', '/keys', { name: 'other', workspace_id: otherWorkspace }, '', other);
    const otherToken = secondKey.json.token;
    check('another organization cannot link these visitors or leads',
      (await link('visitor_lead', visitor, randomUUID(), otherToken)).status === 404
      && (await link('lead_customer', lead, randomUUID(), otherToken)).status === 404);
    check('another organization cannot label or read these identities',
      (await event('journey/topic', { session_id: session, topic: 'other' }, otherToken)).status === 404
      && (await report('people/customer.' + customer, other)).status === 404
      && (await report('summary', other)).json?.data?.visitors === 0);
  } finally {
    await pool.query('DELETE FROM virtual_keys WHERE organization_id = $1', [other]);
    await pool.query('DELETE FROM workspaces WHERE organization_id = $1', [other]);
  }

  const sRule = await admin('POST', '/routing-rules', { name: 'stream-smart', strategy: 'fallback', match: { model: 'streamy' }, priority: 1, targets: [{ provider: 'mock', model: 'mock:fail' }, { provider: 'mock', model: 'mock:echo' }] });
  await sleep(100);
  const sr = await stream({ model: 'mock:streamy', messages: msg('route stream') });
  check('stream: routing rule + failover apply to streamed requests', sr.status === 200 && sr.text === 'mock reply: route stream', JSON.stringify(sr));
  await admin('DELETE', `/routing-rules/${sRule.json.id}`);
  await sleep(100);

  console.log('\nSDKs against this gateway');
  const sdkRoot = join(root, '..', '..', 'packages');
  const runSdk = (label, cmd, args, cwd) => new Promise(resolve => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, TOKENISTT_BASE_URL: `${BASE}/v1`, TOKENISTT_API_KEY: token, PYTHONUTF8: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (out += d));
    p.on('error', () => resolve({ code: 'missing', out }));
    p.on('close', code => resolve({ code, out }));
  });
  if (existsSync(join(sdkRoot, 'sdk-ts', 'dist', 'cjs', 'index.js')) && existsSync(join(sdkRoot, 'sdk-ts', 'tests', 'live.cjs'))) {
    const r = await runSdk('ts', process.execPath, ['tests/live.cjs'], join(sdkRoot, 'sdk-ts'));
    check('TypeScript SDK passes its live test against the gateway', r.code === 0, r.out.slice(-600));
  } else {
    console.log('  (skipped TypeScript SDK: run `npm run build -w packages/sdk-ts` first)');
  }
  const py = existsSync(join(sdkRoot, 'sdk-python', 'tests', 'live.py'))
    ? await runSdk('py', process.env.PYTHON || 'python', ['tests/live.py'], join(sdkRoot, 'sdk-python'))
    : { code: 'missing', out: '' };
  if (py.code === 'missing' || /No module named 'tokenistt'/.test(py.out)) console.log('  (skipped Python SDK: `pip install -e packages/sdk-python` first)');
  else check('Python SDK passes its live test against the gateway', py.code === 0, py.out.slice(-600));

  console.log('\nUsage + enforcement');
  const me = await fetch(`${BASE}/v1/usage/me`, { headers: { authorization: `Bearer ${token}` } });
  const meBody = await me.json();
  check('GET /v1/usage/me reports this key\'s spend', me.status === 200 && meBody.month.requests >= 1 && meBody.month.cost_usd > 0 && meBody.today.requests >= 1 && Array.isArray(meBody.top_models), JSON.stringify(meBody).slice(0, 240));
  check('GET /v1/usage/me rejects a bad key', (await fetch(`${BASE}/v1/usage/me`, { headers: { authorization: 'Bearer tktt_live_nope' } })).status === 401);
  const enf = await admin('POST', '/policies', { name: 'repo required', conditions: { missing_attribution: ['repo'] }, actions: { effect: 'block', message: 'Send x-tokenistt-repo.' } });
  check('enforcement policy created', enf.status === 201, enf.text);
  const noRepo = await chat(token, { model: 'mock:echo', messages: msg('no attribution') });
  check('request without required attribution is blocked', noRepo.status === 403 && /x-tokenistt-repo/.test(JSON.stringify(noRepo.json)), JSON.stringify(noRepo.json));
  const withRepo = await chat(token, { model: 'mock:echo', messages: msg('with attribution') }, { 'x-tokenistt-repo': 'acme/api' });
  check('same request with the attribution header passes', withRepo.status === 200, JSON.stringify(withRepo.json));
  await admin('DELETE', `/policies/${enf.json.id}`);
  const allow = await admin('POST', '/policies', { name: 'only mock:echo', conditions: { model_not_in: ['mock:echo'] }, actions: { effect: 'block', message: 'Model not on the allow-list.' } });
  const denied = await chat(token, { model: 'mock:other', messages: msg('x') });
  const okModel = await chat(token, { model: 'mock:echo', messages: msg('x') });
  check('model allow-list blocks others and admits listed models', denied.status === 403 && okModel.status === 200, `${denied.status}/${okModel.status}`);
  await admin('DELETE', `/policies/${allow.json.id}`);

  console.log('\nGovernance: approval policy');
  const pol = await admin('POST', '/policies', { name: 'prod deploys need sign-off', conditions: { prompt_keyword: 'deploy-prod' }, actions: { effect: 'require_approval', message: 'needs sign-off' } });
  check('policy created', pol.status === 201, pol.text);
  const held = await chat(token, { model: 'mock:echo', messages: msg('please deploy-prod') });
  check('matching request is held with approval_required', held.status === 403 && held.json?.error?.code === 'approval_required' && !!held.json?.error?.approval_id, JSON.stringify(held.json));
  const dec = await admin('POST', `/approvals/${held.json.error.approval_id}/approve`);
  check('admin approves it', dec.status === 200 && dec.json.status === 'approved', dec.text);
  const passed = await chat(token, { model: 'mock:echo', messages: msg('please deploy-prod') });
  check('retried identical request now passes', passed.status === 200, JSON.stringify(passed.json));
  await admin('DELETE', `/policies/${pol.json.id}`);

  console.log('\nRouting + failover');
  const rule = await admin('POST', '/routing-rules', { name: 'smart', strategy: 'fallback', match: { model: 'smart' }, priority: 1, targets: [{ provider: 'mock', model: 'mock:fail' }, { provider: 'mock', model: 'mock:echo' }] });
  check('routing rule created', rule.status === 201, rule.text);
  await sleep(100);
  const routed = await chat(token, { model: 'mock:smart', messages: msg('route me') });
  check('first target fails (500) → router fails over to the next', routed.status === 200 && routed.json?._tokenistt?.routed_model === 'mock:echo', JSON.stringify(routed.json)?.slice(0, 250));

  console.log('\nBYOK key failover');
  await admin('POST', '/provider-keys', { provider: 'mock', api_key: 'mock-bad-key', label: 'primary', priority: 1 });
  await admin('POST', '/provider-keys', { provider: 'mock', api_key: 'mock-good-key', label: 'secondary', priority: 2 });
  const limited = await chat(token, { model: 'mock:limited', messages: msg('use the second key') });
  check('rate-limited key → next key used', limited.status === 200, JSON.stringify(limited.json)?.slice(0, 250));
  await sleep(300);
  const keys = (await admin('GET', '/provider-keys')).json;
  check('failing key is flagged', keys.find(k => k.label === 'primary')?.status === 'failing', JSON.stringify(keys));

  console.log('\nBudgets');
  const tiny = await admin('POST', '/budgets', { scope_type: 'virtual_key', scope_id: vkInternal, cap_usd: 0.000001 });
  check('sub-cent budget cap is rejected (stored to the cent)', tiny.status === 400, tiny.text);
  // The key has spent fractions of a cent so far; record $5 of prior spend, then cap at $1.
  await pool.query(`INSERT INTO transactions (organization_id, virtual_key_id, provider, model, cost_center, cost_usd) VALUES ($1,$2,'mock','mock:echo','CC-E2E',5)`, [orgId, vkInternal]);
  const b = await admin('POST', '/budgets', { scope_type: 'virtual_key', scope_id: vkInternal, cap_usd: 1, enforcement_mode: 'hard_cap', period: 'monthly' });
  check('budget created', b.status === 201, b.text);
  const blocked = await chat(token, { model: 'mock:echo', messages: msg('over budget') });
  check('over-budget request is blocked with 429 budget_exceeded', blocked.status === 429 && blocked.json?.error?.code === 'budget_exceeded', JSON.stringify(blocked.json));
  await sleep(300);
  const alerts = (await admin('GET', '/alerts')).json;
  check('alert recorded for the breach', Array.isArray(alerts) && alerts.length >= 1, JSON.stringify(alerts));
  await admin('PATCH', `/budgets/${b.json.id}`, { is_active: false });

  console.log('\nNative endpoints (/v1/messages, /v1/embeddings)');
  const anth = (headers, body) => fetch(`${BASE}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers }, body: JSON.stringify(body) });
  const aBody = { model: 'claude-3-5-sonnet-20241022', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
  const bogus = await anth({ 'x-api-key': 'tktt_live_not_a_real_key' }, aBody);
  check('/v1/messages rejects an unknown virtual key', bogus.status === 401, String(bogus.status));
  const am = await anth({ 'x-api-key': token, 'x-tokenistt-feature': 'native-e2e' }, aBody);
  const amJson = await am.json().catch(() => null);
  check('/v1/messages works with the virtual key in x-api-key', am.status === 200 && amJson?.id === 'msg_e2e', JSON.stringify(amJson));
  check('/v1/messages returns the cost header', am.headers.get('x-tokenistt-cost') === '0.010500', am.headers.get('x-tokenistt-cost'));
  const as = await anth({ 'x-api-key': token, 'x-tokenistt-feature': 'native-e2e' }, { ...aBody, stream: true });
  const asText = await as.text();
  check('/v1/messages streams SSE through unchanged', as.status === 200 && asText.includes('message_stop') && asText.includes('"output_tokens":1000'), asText.slice(0, 200));
  const emb = await fetch(`${BASE}/v1/embeddings`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ model: 'text-embedding-3-small', input: 'hello' }) });
  const embJson = await emb.json().catch(() => null);
  check('/v1/embeddings works', emb.status === 200 && embJson?.usage?.prompt_tokens === 2000, JSON.stringify(embJson));
  check("the client's virtual key never reaches the provider",
    fixtureSeen.length >= 3 && fixtureSeen.every(c => !String(c.key).includes('tktt_live_')) && fixtureSeen.some(c => c.key === 'sk-ant-e2e-fixture'),
    JSON.stringify(fixtureSeen.map(c => c.key)));
  await sleep(500);
  const nat = (await pool.query(
    `SELECT endpoint, prompt_tokens, completion_tokens, cost_usd::float AS cost, cost_status, feature
       FROM transactions WHERE organization_id = $1 AND endpoint IN ('/v1/messages','/v1/embeddings') ORDER BY created_at`, [orgId])).rows;
  const m1 = nat.find(r => r.endpoint === '/v1/messages' && r.prompt_tokens === 1000);
  const m2 = nat.find(r => r.endpoint === '/v1/messages' && r.prompt_tokens === 2000);
  const e1 = nat.find(r => r.endpoint === '/v1/embeddings');
  check('/v1/messages is in the ledger at the right price, attributed to its feature', m1 && Math.abs(m1.cost - 0.0105) < 1e-9 && m1.feature === 'native-e2e' && m1.cost_status === 'ok', JSON.stringify(nat));
  check('streamed /v1/messages is in the ledger with usage from the events', m2 && m2.completion_tokens === 1000 && Math.abs(m2.cost - 0.021) < 1e-9, JSON.stringify(nat));
  check('/v1/embeddings is in the ledger with no completion tokens', e1 && e1.prompt_tokens === 2000 && e1.completion_tokens === 0 && Math.abs(e1.cost - 0.00004) < 1e-9, JSON.stringify(nat));

  console.log('\nRunaway breaker');
  await pool.query(`INSERT INTO breaker_settings (organization_id, mode) VALUES ($1,'enforce') ON CONFLICT (organization_id) DO UPDATE SET mode = 'enforce', thresholds = '{}'`, [orgId]);
  await sleep(6000); // the gateway caches settings for 5s
  const stuckHistory = [{ role: 'user', content: 'fix the test' }, ...[1, 2, 3, 4, 5].flatMap(i => [
    { role: 'assistant', content: [{ type: 'tool_use', id: `tu_${i}`, name: 'Bash', input: { command: 'npm test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu_${i}`, content: '1 failing' }] },
  ])];
  const asRun = (run, body) => anth({ 'x-api-key': token, 'x-tokenistt-run': run }, { ...aBody, ...body });
  const upstreamBefore = fixtureSeen.length;
  const stuck = await asRun('loop-1', { messages: stuckHistory });
  const stuckJson = await stuck.json().catch(() => null);
  check('a looping run on /v1/messages is stopped with 403 circuit_open', stuck.status === 403 && stuckJson?.error?.code === 'circuit_open' && stuckJson?.error?.rule === 'tool_loop', `${stuck.status} ${JSON.stringify(stuckJson)}`);
  check('the stopped request never reaches the provider', fixtureSeen.length === upstreamBefore, String(fixtureSeen.length - upstreamBefore));
  const healthy = await asRun('healthy-1', {});
  check('another run on the same key keeps working', healthy.status === 200, String(healthy.status));
  await sleep(700);
  const brow = (await pool.query(`SELECT cost_usd::float AS cost, error_code FROM transactions WHERE organization_id = $1 AND provider = 'breaker' ORDER BY id DESC LIMIT 1`, [orgId])).rows[0];
  check('the stopped request is in the ledger at no cost', brow?.error_code === 'circuit_open' && brow.cost === 0, JSON.stringify(brow));
  const btrip = (await pool.query(`SELECT status, rule FROM breaker_trips WHERE organization_id = $1 AND run_id = 'loop-1'`, [orgId])).rows;
  check('one open trip is recorded', btrip.length === 1 && btrip[0].status === 'open' && btrip[0].rule === 'tool_loop', JSON.stringify(btrip));

  const oStuck = [{ role: 'user', content: 'fix' }, ...[1, 2, 3, 4, 5].flatMap(i => [
    { role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'run', arguments: '{"c":"npm test"}' } }] },
    { role: 'tool', content: 'fail', tool_call_id: `c${i}` },
  ])];
  const ochat = await chat(token, { model: 'mock:echo', messages: oStuck }, { 'x-tokenistt-run': 'loop-chat' });
  check('a looping run on /v1/chat/completions is stopped too', ochat.status === 403 && ochat.json?.error?.code === 'circuit_open', `${ochat.status} ${JSON.stringify(ochat.json)}`);

  await pool.query(`UPDATE breaker_settings SET thresholds = '{"token_burn": 100}' WHERE organization_id = $1`, [orgId]);
  await sleep(6000);
  const s1 = await asRun('stream-burn', { stream: true });
  await s1.text();
  await sleep(800);
  const s2 = await asRun('stream-burn', { messages: [{ role: 'user', content: 'again' }] });
  const s2Json = await s2.json().catch(() => null);
  check('usage from a streamed response counts toward the limits', s1.status === 200 && s2.status === 403 && s2Json?.error?.rule === 'token_burn', `${s1.status} ${s2.status} ${JSON.stringify(s2Json)}`);

  await pool.query(`UPDATE breaker_settings SET mode = 'alert_only', thresholds = '{}' WHERE organization_id = $1`, [orgId]);
  await sleep(6000);
  const soft = await asRun('loop-soft', { messages: stuckHistory });
  await soft.text();
  check('alert_only never blocks and says what it would have done', soft.status === 200 && soft.headers.get('x-tokenistt-breaker') === 'would_trip; rule=tool_loop', `${soft.status} ${soft.headers.get('x-tokenistt-breaker')}`);
  // switching to enforce while a run is only flagged must leave a trip that can be resumed
  await admin('PATCH', '/breaker/settings', { mode: 'enforce' });
  const hard = await asRun('loop-soft', { messages: stuckHistory });
  const hardJson = await hard.json().catch(() => null);
  await sleep(800);
  const waiting = (await admin('GET', '/breaker/trips?status=open')).json ?? [];
  check('after alert_only → enforce, the id in the 403 is an open trip',
    hard.status === 403 && waiting.some(t => t.id === hardJson?.error?.trip_id), `${hard.status} ${hardJson?.error?.trip_id} ${JSON.stringify(waiting.map(t => t.id))}`);
  const freed = await admin('POST', `/breaker/trips/${hardJson?.error?.trip_id}/resume`);
  const after = await asRun('loop-soft', { messages: stuckHistory });
  await after.text();
  check('and resuming it releases the run', freed.status === 200 && after.status === 200, `${freed.status} ${after.status}`);
  await pool.query(`UPDATE breaker_settings SET mode = 'off' WHERE organization_id = $1`, [orgId]);
  await sleep(6000);

  console.log('\nAttribution & audit');
  const attr = (await admin('GET', '/attribution')).json;
  check('spend attributed to feature=search and repo=acme/api', attr.some(a => a.dimension === 'feature' && a.value === 'search') && attr.some(a => a.dimension === 'repo' && a.value === 'acme/api'), JSON.stringify(attr).slice(0, 300));
  const audit = (await admin('GET', '/audit')).json;
  const acts = audit.actions.map(a => a.action);
  check('admin actions audited', ['key.create', 'policy.create', 'approval.approve', 'routing_rule.create', 'budget.create'].every(a => acts.includes(a)), acts.join(','));
  const decisions = audit.decisions.map(d => `${d.kind}:${d.decision}`);
  check('automated decisions audited (policy, routing, budget)', ['policy:require_approval', 'routing:route', 'budget:block'].every(d => decisions.includes(d)), decisions.join(','));

  const csv = await fetch(`${BASE}/v1/admin/reports/export?organization_id=${orgId}`, { headers: { 'x-admin-secret': ADMIN_SECRET } });
  check('CSV export works', csv.status === 200 && (await csv.text()).startsWith('cost_center,'));

  const m = await fetch(`${BASE}/metrics`);
  check('/metrics reachable in dev', m.status === 200);
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  console.error('\nE2E aborted:', err.message);
} finally {
  fixture.close();
  server.kill();
  await sleep(300);
  try {
    if (orgId) {
      for (const t of ['journey_topics', 'journey_links', 'approval_requests', 'budget_alerts', 'budgets', 'policies', 'routing_rules', 'provider_keys', 'transactions', 'virtual_keys', 'workspaces']) {
        await pool.query(`DELETE FROM ${t} WHERE organization_id = $1`, [orgId]);
      }
    }
  } catch { /* best effort cleanup */ }
  await pool.end();
}

const bad = results.filter(r => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} checks passed`);
if (bad.length || failed) {
  if (bad.length) {
    console.log('Server log tail:\n' + serverLog.slice(-1500));
    writeFileSync(join(root, 'e2e_server.log'), serverLog);
  }
  process.exit(1);
}
