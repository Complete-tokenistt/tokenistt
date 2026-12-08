import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { managementRouter } from '../routes/management.js';
import { getPool, closePool } from '../db/pool.js';
import { breaker } from '../services/breaker/index.js';
import { waitForRedis } from '../services/redis.js';

const hasDb = !!process.env.DATABASE_URL;
const sfx = randomUUID().slice(0, 8);
const JWT_SECRET = 'j'.repeat(40);
let server: http.Server;
let base = '';
let orgA = '';
let orgB = '';

function jwt(orgId: string, role: string) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub: randomUUID(), orgId, email: `${role}@example.com`, role, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  return `${h}.${p}.${createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`;
}
async function call(method: string, path: string, org: string, role: string, body?: unknown) {
  const r = await fetch(`${base}/v1/admin/breaker${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt(org, role)}` }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
}

let turns = 0;
const loopBody = () => ({
  model: 'm',
  messages: [{ role: 'user', content: 'fix' }, ...Array.from({ length: 5 }, () => {
    const id = `t${++turns}`;
    return [
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { c: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'fail' }] },
    ];
  }).flat()],
});
const checkRun = (org: string, run: string) =>
  breaker.check({ auth: { organizationId: BigInt(org), virtualKeyId: 1n }, headers: { 'x-tokenistt-run': run }, body: loopBody(), requestId: 'q' });

/** Trips a fresh run through the real breaker and waits for its row. */
async function openTrip(org: string) {
  const run = `api-${randomUUID().slice(0, 8)}`;
  const r = await checkRun(org, run);
  assert.equal(r.action, 'block', JSON.stringify(r));
  const id = (r as { tripId: string }).tripId;
  for (let i = 0; i < 100; i++) {
    if ((await getPool().query('SELECT 1 FROM breaker_trips WHERE public_id::text = $1', [id])).rowCount) return { id, run };
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('trip row never appeared');
}
const audited = async (org: string, action: string) => {
  for (let i = 0; i < 40; i++) {
    if ((await getPool().query('SELECT 1 FROM audit_log WHERE organization_id = $1 AND action = $2', [org, action])).rowCount) return true;
    await new Promise((res) => setTimeout(res, 50));
  }
  return false;
};

describe('breaker management API', { skip: !hasDb && 'DATABASE_URL not set' }, () => {
  before(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    if (process.env.REDIS_URL) await waitForRedis();
    const app = express();
    app.use(express.json());
    app.use('/v1/admin', managementRouter);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const mk = async (n: string) =>
      (await getPool().query(`INSERT INTO organizations (name, slug) VALUES ($1,$2) RETURNING id::text`, [`BrkApi${n} ${sfx}`, `brkapi-${n}-${sfx}`])).rows[0].id as string;
    orgA = await mk('a');
    orgB = await mk('b');
    assert.equal((await call('PATCH', '/settings', orgA, 'owner', { mode: 'enforce' })).status, 200);
  });
  after(async () => { server.close(); await closePool(); });

  it('lets a viewer read but not decide', async () => {
    const { id } = await openTrip(orgA);
    const list = await call('GET', '/trips?status=open', orgA, 'viewer');
    assert.equal(list.status, 200);
    assert.ok(list.json.some((t: any) => t.id === id));
    const one = await call('GET', `/trips/${id}`, orgA, 'viewer');
    assert.equal(one.json.rule, 'tool_loop');
    assert.equal(one.json.session, null);
    assert.equal((await call('GET', '/settings', orgA, 'viewer')).json.mode, 'enforce');
    for (const role of ['viewer', 'developer']) {
      assert.equal((await call('POST', `/trips/${id}/resume`, orgA, role)).status, 403);
      assert.equal((await call('POST', `/trips/${id}/kill`, orgA, role)).status, 403);
    }
  });

  it('keeps organizations apart', async () => {
    const { id } = await openTrip(orgA);
    assert.equal((await call('GET', `/trips/${id}`, orgB, 'owner')).status, 404);
    assert.equal((await call('POST', `/trips/${id}/resume`, orgB, 'owner')).status, 404);
    assert.equal((await call('POST', `/trips/${id}/kill`, orgB, 'owner')).status, 404);
    assert.deepEqual((await call('GET', '/trips', orgB, 'owner')).json, []);
    assert.equal((await call('GET', '/settings', orgB, 'owner')).json.mode, 'alert_only');
    assert.equal((await call('GET', `/trips/${id}`, orgA, 'owner')).json.status, 'open');
  });

  it('resumes a run so its next request passes, once, with an audit entry', async () => {
    const { id, run } = await openTrip(orgA);
    const r = await call('POST', `/trips/${id}/resume`, orgA, 'finance');
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'resumed');
    assert.equal(r.json.decided_by, 'finance@example.com');
    assert.notEqual((await checkRun(orgA, run)).action, 'block');
    assert.equal((await call('POST', `/trips/${id}/resume`, orgA, 'finance')).status, 409);
    assert.ok(await audited(orgA, 'breaker.resume'));
  });

  it('records an alert-only review with tenant and role checks', async () => {
    const run = `review-${randomUUID()}`;
    assert.equal((await checkRun(orgB, run)).action, 'flag');
    let id: string | undefined;
    for (let attempt = 0; attempt < 40 && !id; attempt++) {
      const list = await call('GET', '/trips?status=flagged', orgB, 'viewer');
      id = list.json.find((trip: { run_id: string }) => trip.run_id === run)?.id;
      if (!id) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(id, 'the asynchronous trip record should appear');
    const path = `/trips/${id}/review`;
    assert.equal((await call('PATCH', path, orgA, 'owner', { expected_behavior: true })).status, 404);
    assert.equal((await call('PATCH', path, orgB, 'viewer', { expected_behavior: true })).status, 403);
    assert.equal((await call('PATCH', path, orgB, 'owner', { expected_behavior: 'true' })).status, 400);
    assert.equal((await call('PATCH', path, orgB, 'owner', { expected_behavior: true })).status, 200);
    assert.equal((await call('GET', `/trips/${id}`, orgB, 'viewer')).json.expected_behavior, true);
    assert.ok(await audited(orgB, 'breaker.review'));
  });

  it('kills a run so it stays blocked', async () => {
    const { id, run } = await openTrip(orgA);
    assert.equal((await call('POST', `/trips/${id}/kill`, orgA, 'admin')).json.status, 'killed');
    const next = await checkRun(orgA, run);
    assert.equal(next.action, 'block');
    assert.match((next as { reason: string }).reason, /^This run was killed\./);
    assert.ok(await audited(orgA, 'breaker.kill'));
  });

  it('restricts and validates settings changes', async () => {
    assert.equal((await call('PATCH', '/settings', orgB, 'finance', { mode: 'enforce' })).status, 403);
    const ok = await call('PATCH', '/settings', orgB, 'developer', { thresholds: { velocity: 12, run_cost: null }, cooldownSeconds: 120 });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.thresholds.velocity, 12);
    assert.equal(ok.json.thresholds.run_cost, null);
    assert.equal(ok.json.cooldownSeconds, 120);
    for (const bad of [{ mode: 'x' }, { thresholds: { velocity: -1 } }, { thresholds: { velocity: '9' } }, { thresholds: { nope: 1 } },
      { thresholds: [1] }, { cooldownSeconds: 30 }, { cooldownSeconds: 100000 }, { cooldownSeconds: 90.5 }]) {
      assert.equal((await call('PATCH', '/settings', orgB, 'owner', bad)).status, 400, JSON.stringify(bad));
    }
    assert.ok(await audited(orgB, 'breaker.settings'));
  });

  it('rejects an unknown status filter and a malformed id', async () => {
    assert.equal((await call('GET', '/trips?status=nope', orgA, 'viewer')).status, 400);
    assert.equal((await call('GET', '/trips/abc', orgA, 'viewer')).status, 404);
  });
});
