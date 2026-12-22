import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { POST as invite } from '../app/api/invitations/route';
import { POST as accept } from '../app/api/auth/accept-invite/route';
import { POST as login } from '../app/api/auth/login/route';
import { signJwt } from '../lib/auth';
import { getPool } from '../lib/db';
import type { Role } from '../lib/rbac';

test('organization invitations enforce permissions, expiry, and single use', async (t) => {
  process.env.AUTH_MODE = 'jwt';
  process.env.STRICT_AUTH = 'true';
  process.env.JWT_SECRET = 'test-only-signing-key-for-invitations';
  const pool = getPool();
  t.after(() => pool.end());
  // Run against the migrated test database. Invitation audit records are append-only.
  const suffix = randomUUID();

  async function createOrganization(label: string) {
    const { rows: [org] } = await pool.query<{ id: string }>(
      'INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id::text',
      [label, `${label}-${suffix}`]
    );
    return org.id;
  }
  const orgId = await createOrganization('invitations');
  const otherOrg = await createOrganization('other-invitations');

  async function actor(role: Role, organization = orgId) {
    const email = `${role}-${suffix}@example.test`;
    const { rows: [user] } = await pool.query<{ public_id: string }>(`
      INSERT INTO users (organization_id, email, role, password_hash)
      VALUES ($1, $2, $3, 'fixture') RETURNING public_id::text
    `, [organization, email, role]);
    return signJwt({ email, sub: user.public_id, orgId: organization, role });
  }

  function request(body: object, jwt?: string) {
    return new NextRequest('http://localhost/api/test', {
      method: 'POST',
      headers: jwt ? { authorization: `Bearer ${jwt}` } : {},
      body: JSON.stringify(body),
    });
  }

  const owner = await actor('owner');
  const developer = await actor('developer');
  const admin = await actor('admin');
  const email = `member-${suffix}@example.test`;
  const body = { email, role: 'developer' };
  assert.equal((await invite(request(body))).status, 401);
  assert.equal((await invite(request(body, developer))).status, 403);
  assert.equal((await invite(request({ email, role: 'owner' }, owner))).status, 400);
  assert.equal((await invite(request({ email, role: 'admin' }, admin))).status, 403);

  const first = await invite(request(body, owner));
  assert.equal(first.status, 201);
  const { token: previousToken } = await first.json();
  const reissued = await invite(request(body, owner));
  assert.equal(reissued.status, 201);
  const { token, expiresAt } = await reissued.json();
  assert.ok(new Date(expiresAt).getTime() > Date.now());
  const stored = await pool.query('SELECT token_hash FROM organization_invitations WHERE email = $1', [email]);
  assert.notEqual(stored.rows[0].token_hash, token);

  const password = 'local-test-password-1234';
  assert.equal((await accept(request({ token: previousToken, password }))).status, 404);
  const attempts = await Promise.all([accept(request({ token, password })), accept(request({ token, password }))]);
  assert.deepEqual(attempts.map((response) => response.status).sort(), [200, 404]);
  await pool.query('INSERT INTO users (organization_id, email) VALUES ($1, $2)', [otherOrg, email]);
  const signedIn = await login(request({ email, password }));
  assert.equal(signedIn.status, 200);
  const { user } = await signedIn.json();
  assert.equal(user.orgId, orgId);
  assert.equal(user.role, 'developer');

  const otherOwner = await actor('owner', otherOrg);
  const duplicate = await invite(request(body, otherOwner));
  assert.equal(duplicate.status, 201);
  assert.equal((await accept(request({ token: (await duplicate.json()).token, password }))).status, 409);
  await pool.query("UPDATE organization_invitations SET expires_at = now() - interval '1 minute' WHERE email = $1", [email]);
  const expires = await invite(request({ email: `expired-${email}`, role: 'viewer' }, owner));
  const { token: expiredToken } = await expires.json();
  await pool.query("UPDATE organization_invitations SET expires_at = now() - interval '1 minute' WHERE email = $1", [`expired-${email}`]);
  assert.equal((await accept(request({ token: expiredToken, password }))).status, 404);
  const audit = await pool.query('SELECT action FROM audit_log WHERE organization_id = $1', [orgId]);
  assert.equal(audit.rows.filter((row) => row.action === 'invitation.accept').length, 1);
});
