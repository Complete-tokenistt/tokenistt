import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { managementRouter } from '../routes/management.js';
import { journeyRouter } from '../routes/journey.js';
import { getPool } from '../db/pool.js';
import { can, spendScope } from '../middleware/adminAuth.js';

const hasDb = !!process.env.DATABASE_URL;
const sfx = randomUUID().slice(0, 8);
const JWT_SECRET = 'v'.repeat(40);

let server: http.Server;
let base = '';
let org: string;
const users: Record<string, string> = {};

function jwt(sub: string, role: string) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub, orgId: org, email: `${role}-${sfx}@example.com`, role, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  return `${h}.${p}.${createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`;
}

async function get(path: string, token: string) {
  const r = await fetch(`${base}/v1/admin${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, json: await r.json().catch(() => null) as any };
}

describe('spend:read_all role matrix', () => {
  it('gives organization-wide spend to owner, admin, finance and viewer, not developer', () => {
    for (const role of ['owner', 'admin', 'finance', 'viewer'] as const) assert.equal(can(role, 'spend:read_all'), true, role);
    assert.equal(can('developer', 'spend:read_all'), false);
    assert.deepEqual(spendScope({ actor: 'd', role: 'developer', organizationId: '1', userPublicId: 'u' }), { kind: 'self', userPublicId: 'u' });
    assert.deepEqual(spendScope({ actor: 'operator', role: 'owner', organizationId: null }), { kind: 'organization' });
  });
});

describe('spend visibility by role', { skip: !hasDb && 'DATABASE_URL not set' }, () => {
  before(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    const app = express();
    app.use(express.json());
    app.use('/v1', journeyRouter);
    app.use('/v1/admin', managementRouter);
    server = http.createServer(app);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const pool = getPool();
    org = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1,$2) RETURNING id::text`, [`Vis ${sfx}`, `vis-${sfx}`])).rows[0].id;
    for (const name of ['alice', 'bob', 'carol']) {
      const row = (await pool.query(`INSERT INTO users (organization_id, email, role) VALUES ($1,$2,'developer') RETURNING id::text, public_id::text`,
        [org, `${name}-${sfx}@example.com`])).rows[0];
      users[name] = row.public_id;
      users[`${name}_id`] = row.id;
    }
    // alice owns a personal key; bob created a shared key; a third key belongs to nobody.
    const key = async (name: string, owner: string | null, creator: string | null) =>
      (await pool.query(`INSERT INTO virtual_keys (organization_id, name, key_prefix, key_hash, status, owner_user_id, created_by)
                          VALUES ($1,$2,$3,$4,'active',$5,$6) RETURNING id::text`,
        [org, `${name}-${sfx}`, `tktt_live_${name}_${sfx}`, `hash-${name}-${sfx}`, owner, creator])).rows[0].id;
    const alice = await key('alice', users.alice_id, users.alice_id);
    const shared = await key('shared', null, users.bob_id);
    const orphan = await key('orphan', null, null);
    const tx = (vk: string, actor: string, cost: number) =>
      pool.query(`INSERT INTO transactions (organization_id, virtual_key_id, actor, provider, model, cost_center, cost_usd, status, request_id)
                  VALUES ($1,$2,$3,'openai','gpt-4o','CC-1',$4,'success',$5)`, [org, vk, actor, cost, randomUUID()]);
    await tx(alice, 'alice', 1);
    await tx(alice, 'alice', 2);
    await tx(shared, 'svc', 10);
    await tx(orphan, 'batch', 100);
  });

  after(async () => {
    server.close();
    const pool = getPool();
    for (const t of ['transactions', 'virtual_keys', 'users']) await pool.query(`DELETE FROM ${t} WHERE organization_id = $1`, [org]).catch(() => {});
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [org]).catch(() => {});
  });

  const total = (body: any) => Number(body.rows[0]?.cost_usd ?? 0);

  it('finance sees the whole organization', async () => {
    const t = jwt(randomUUID(), 'finance');
    const summary = await get('/usage/summary', t);
    assert.equal(summary.status, 200);
    assert.equal(summary.json.spend_scope, 'organization');
    assert.equal(total(summary.json), 113);
    assert.equal((await get('/requests', t)).json.data.length, 4);
    assert.equal((await get('/keys', t)).json.length, 3);
  });

  it('a developer sees only usage booked to keys they own', async () => {
    const t = jwt(users.alice, 'developer');
    const summary = await get('/usage/summary', t);
    assert.equal(summary.json.spend_scope, 'self');
    assert.equal(total(summary.json), 3);
    const requests = await get('/requests', t);
    assert.equal(requests.json.spend_scope, 'self');
    assert.deepEqual(requests.json.data.map((r: any) => r.actor), ['alice', 'alice']);
    assert.deepEqual((await get('/keys', t)).json.map((k: any) => k.name), [`alice-${sfx}`]);
  });

  it('a developer also sees keys they created for others', async () => {
    const t = jwt(users.bob, 'developer');
    assert.equal(total((await get('/usage/summary', t)).json), 10);
    assert.deepEqual((await get('/keys', t)).json.map((k: any) => k.name), [`shared-${sfx}`]);
  });

  it('a developer with no keys sees nothing, and filters cannot widen the scope', async () => {
    const t = jwt(users.carol, 'developer');
    assert.equal((await get('/usage/summary', t)).json.rows.length, 0);
    assert.equal((await get('/requests?actor=alice', t)).json.data.length, 0);
    assert.equal((await get('/keys', t)).json.length, 0);
    // A token for a user who is not in this organization's users table matches no key.
    assert.equal((await get('/requests', jwt(randomUUID(), 'developer'))).json.data.length, 0);
  });

  it('organization-wide reports need spend:read_all', async () => {
    const dev = jwt(users.alice, 'developer');
    assert.equal((await get('/attribution', dev)).status, 403);
    assert.equal((await get('/journey/summary', dev)).status, 403);
    assert.equal((await get('/attribution', jwt(randomUUID(), 'viewer'))).status, 200);
  });

  it('whoami reports the scope', async () => {
    assert.equal((await get('/whoami', jwt(users.alice, 'developer'))).json.spend_scope, 'self');
    assert.equal((await get('/whoami', jwt(randomUUID(), 'admin'))).json.spend_scope, 'organization');
  });
});
