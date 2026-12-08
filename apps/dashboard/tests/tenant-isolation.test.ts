import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { GET as getKey } from '../app/api/providers/virtual-key/route';
import { GET as listProjects, POST as createProject } from '../app/api/projects/route';
import { GET as listTeams } from '../app/api/teams/route';
import { GET as listPolicies, PUT as updatePolicy, DELETE as deletePolicy } from '../app/api/policies/route';
import { signJwt } from '../lib/auth';
import { getPool } from '../lib/db';

test('dashboard records and aggregates stay inside the authenticated organization', async (t) => {
  const pool = getPool();
  const suffix = randomUUID();
  const orgIds: string[] = [];
  let globalPolicy: string | undefined;
  t.after(async () => {
    try {
      if (globalPolicy) await pool.query('DELETE FROM policies WHERE public_id = $1', [globalPolicy]);
      await pool.query('DELETE FROM organizations WHERE id = ANY($1::bigint[])', [orgIds]);
    } finally {
      await pool.end();
    }
  });

  for (const label of ['alpha', 'beta', 'empty']) {
    const { rows } = await pool.query(
      'INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id::text',
      [label, `${label}-${suffix}`]
    );
    orgIds.push(rows[0].id);
  }
  const [alpha, beta, empty] = orgIds;

  function request(orgId: string, method = 'GET', body?: object, query = '') {
    const token = signJwt({ sub: randomUUID(), orgId, email: 'test@example.test', role: 'owner' });
    return new NextRequest(`http://localhost/api/test${query}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  }

  await t.test('key summaries select only active keys owned by the caller', async () => {
    await pool.query(`INSERT INTO virtual_keys (organization_id, name, key_prefix, key_hash) VALUES
      ($1, 'Alpha key', 'alpha', $3), ($2, 'Beta key', 'beta', $4)`, [alpha, beta, randomUUID(), randomUUID()]);
    const alphaResponse = await getKey(request(alpha));
    assert.equal(alphaResponse.status, 200);
    assert.equal((await alphaResponse.json()).key.prefix, 'alpha');
    assert.equal((await (await getKey(request(beta))).json()).key.prefix, 'beta');
    assert.equal((await (await getKey(request(empty))).json()).key, null);
  });

  await t.test('project creation and reporting scope linked records to the caller', async () => {
    const { rows: [teamA, teamB] } = await pool.query(`INSERT INTO teams (organization_id, name, slug)
      VALUES ($1, 'Alpha team', 'a'), ($2, 'Beta team', 'b') RETURNING id::text`, [alpha, beta]);

    const foreign = await createProject(request(alpha, 'POST', { name: 'Foreign team', team_id: teamB.id }));
    assert.equal(foreign.status, 404);
    const own = await createProject(request(alpha, 'POST', { name: 'Own team', team_id: teamA.id }));
    assert.equal(own.status, 200);
    const { project } = await own.json();
    const unassigned = await createProject(request(alpha, 'POST', { name: 'Unassigned project' }));
    assert.equal(unassigned.status, 200);

    // Older rows may contain references that predate the route-level scope checks.
    await pool.query(`INSERT INTO projects (organization_id, team_id, name, slug)
      VALUES ($1, $2, 'Legacy project', 'legacy')`, [alpha, teamB.id]);
    await pool.query(`INSERT INTO transactions (organization_id, team_id, project_id, provider, model, cost_center, cost_usd)
      VALUES ($1, $3, $4, 'mock', 'mock:echo', 'same', 2),
             ($2, $3, $4, 'mock', 'mock:echo', 'same', 100)`, [alpha, beta, teamA.id, project.id]);

    const { projects } = await (await listProjects(request(alpha))).json();
    assert.equal(projects.find((row: { name: string }) => row.name === 'Legacy project').team_name, 'Unassigned');
    assert.equal(projects.find((row: { id: string }) => row.id === project.id).total_spend, 2);
    assert.equal(projects.find((row: { id: string }) => row.id === project.id).request_count, 1);
    const { teams: alphaTeams } = await (await listTeams(request(alpha))).json();
    assert.equal(alphaTeams[0].total_spend, 2);
    const { teams: betaTeams } = await (await listTeams(request(beta))).json();
    assert.equal(betaTeams[0].active_projects, 0);
  });

  await t.test('tenant sessions only list and mutate their own policies', async () => {
    const { rows: [owned, foreign, shared] } = await pool.query(`INSERT INTO policies (organization_id, name)
      VALUES ($1, 'Owned policy'), ($2, 'Foreign policy'), (NULL, 'Operator policy')
      RETURNING public_id::text`, [alpha, beta]);
    globalPolicy = shared.public_id;
    assert.deepEqual((await (await listPolicies(request(alpha))).json()).map((row: { public_id: string }) => row.public_id), [owned.public_id]);
    for (const policy of [foreign, shared]) {
      const body = { public_id: policy.public_id, is_enabled: false };
      assert.equal((await updatePolicy(request(alpha, 'PUT', body))).status, 404);
      assert.equal((await deletePolicy(request(alpha, 'DELETE', undefined, `?public_id=${policy.public_id}`))).status, 404);
    }
    assert.equal((await updatePolicy(request(alpha, 'PUT', { public_id: owned.public_id, is_enabled: false }))).status, 200);
  });
});
