import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { GET as summary } from '../app/api/summary/route';
import { GET as usage } from '../app/api/usage/route';
import { GET as explorer } from '../app/api/explorer/route';
import { GET as providers } from '../app/api/providers/route';
import { GET as chargebacks } from '../app/api/chargebacks/route';
import { GET as team } from '../app/api/team/route';
import { signJwt } from '../lib/auth';
import { getPool } from '../lib/db';
import type { Role } from '../lib/rbac';

test('developers see only their own keys; organization-wide reports need spend:read_all', async (t) => {
  const pool = getPool();
  const suffix = randomUUID();
  const { rows: [{ id: org }] } = await pool.query(
    'INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id::text', ['vis', `vis-${suffix}`]);
  t.after(async () => {
    try {
      await pool.query('DELETE FROM transactions WHERE organization_id = $1', [org]);
      await pool.query('DELETE FROM organizations WHERE id = $1', [org]);
    } finally {
      await pool.end();
    }
  });

  const { rows: [dev] } = await pool.query(
    `INSERT INTO users (organization_id, email, role) VALUES ($1, 'dev@example.test', 'developer') RETURNING id::text, public_id::text`, [org]);
  const key = async (name: string, owner: string | null) => (await pool.query(
    `INSERT INTO virtual_keys (organization_id, name, key_prefix, key_hash, owner_user_id) VALUES ($1, $2, $2, $3, $4) RETURNING id::text`,
    [org, `${name}-${suffix}`, randomUUID(), owner])).rows[0].id;
  const mine = await key('mine', dev.id);
  const shared = await key('shared', null);
  await pool.query(
    `INSERT INTO transactions (organization_id, virtual_key_id, actor, provider, model, endpoint, cost_center, cost_usd, total_tokens, status)
     VALUES ($1,$2,'dev','openai','gpt-4o','/v1/chat/completions','default',2,10,'success'),
            ($1,$3,'svc','anthropic','claude-sonnet-4-6','/v1/messages','default',40,10,'success')`, [org, mine, shared]);

  const request = (role: Role, sub: string = randomUUID(), query = '') => new NextRequest(`http://localhost/api/test${query}`, {
    headers: { Authorization: `Bearer ${signJwt({ sub, orgId: org, email: `${role}@example.test`, role })}` },
  });

  await t.test('finance sees every key', async () => {
    const body = await (await summary(request('finance'))).json();
    assert.equal(body.spend_scope, 'organization');
    assert.equal(body.total_spend_usd, 42);
    assert.equal((await (await usage(request('finance'))).json()).requests.length, 2);
  });

  await t.test('a developer sees only usage on keys they own', async () => {
    const body = await (await summary(request('developer', dev.public_id))).json();
    assert.equal(body.spend_scope, 'self');
    assert.equal(body.total_spend_usd, 2);
    assert.deepEqual(body.breakdown.map((b: any) => b.provider), ['openai']);
    assert.equal((await (await usage(request('developer', dev.public_id))).json()).requests.length, 1);
    const ex = await (await explorer(request('developer', dev.public_id, '?groupBy=provider'))).json();
    assert.equal(JSON.stringify(ex).includes('openai'), true);
    assert.equal(JSON.stringify(ex).includes('anthropic'), false);
    const prov = await (await providers(request('developer', dev.public_id))).json();
    assert.equal(JSON.stringify(prov).includes('openai'), true);
    assert.equal(JSON.stringify(prov).includes('anthropic'), false);
  });

  await t.test('a developer with no keys sees no spend', async () => {
    assert.equal((await (await summary(request('developer'))).json()).total_spend_usd, 0);
  });

  await t.test('organization-wide reports return 403 to a developer', async () => {
    assert.equal((await chargebacks(request('developer', dev.public_id))).status, 403);
    assert.equal((await team(request('developer', dev.public_id))).status, 403);
    assert.equal((await team(request('viewer'))).status, 200);
  });
});
