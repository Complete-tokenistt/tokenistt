import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getPool, closePool } from '../db/pool.js';
import { getSettings, saveSettings, insertTrip, listTrips, getTrip, decideTrip } from '../services/breaker/repo.js';
import { dbTripSink } from '../services/breaker/trips.js';
import type { NewTrip } from '../services/breaker/trips.js';

const hasDb = !!process.env.DATABASE_URL;
const sfx = randomUUID().slice(0, 8);
let orgA = '';
let orgB = '';

const trip = (org: string, over: Partial<NewTrip> = {}): NewTrip => ({
  publicId: randomUUID(), organizationId: org, virtualKeyId: '1', runId: `run-${randomUUID().slice(0, 8)}`, rule: 'tool_loop',
  scope: 'run', mode: 'enforce', reason: 'looped', evidence: { count: 5 },
  snapshot: { requests: 5, tokens: 100, costUsd: 0, costComplete: false }, expiresAt: new Date(Date.now() + 900_000), ...over,
});

const until = async <T>(f: () => Promise<T | undefined | null | false>): Promise<T> => {
  for (let i = 0; i < 100; i++) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('condition not met in time');
};

describe('breaker repository and trip side effects', { skip: !hasDb && 'DATABASE_URL not set' }, () => {
  before(async () => {
    delete process.env.SLACK_WEBHOOK_URL;
    delete process.env.BUDGET_ALERT_WEBHOOK_URL;
    delete process.env.SMTP_URL;
    const mk = async (n: string) =>
      (await getPool().query(`INSERT INTO organizations (name, slug) VALUES ($1,$2) RETURNING id::text`, [`Brk${n} ${sfx}`, `brk-${n}-${sfx}`])).rows[0].id as string;
    orgA = await mk('a');
    orgB = await mk('b');
  });
  after(async () => { await closePool(); });

  it('returns defaults without a row, and merges stored thresholds over them', async () => {
    assert.equal((await getSettings(orgA)).mode, 'alert_only');
    const saved = await saveSettings(orgA, { thresholds: { velocity: 10, error_storm: null } as never }, 'tester');
    assert.equal(saved.thresholds.velocity, 10);
    assert.equal(saved.thresholds.error_storm, null);
    assert.equal(saved.thresholds.tool_loop, 5);
    const again = await saveSettings(orgA, { mode: 'enforce' }, 'tester');
    assert.equal(again.thresholds.velocity, 10);
    assert.equal((await getSettings(orgA)).mode, 'enforce');
    assert.equal((await getSettings(orgB)).thresholds.velocity, 90);
  });

  it('turns a flagged row into an open one that can be decided when the run is then stopped', async () => {
    const flagged = trip(orgA, { mode: 'alert_only' });
    await insertTrip(flagged);
    const stopped = { ...flagged, publicId: randomUUID(), mode: 'enforce' as const, reason: 'now stopped' };
    assert.equal(await insertTrip(stopped), true, 'the stop must be announced');
    const row = await getTrip(orgA, stopped.publicId);
    assert.equal(row?.status, 'open', 'the id in the 403 must exist and be open');
    assert.equal(row?.reason, 'now stopped');
    assert.equal(row?.hit_count, 1);
    assert.equal((await decideTrip(orgA, stopped.publicId, 'resumed', 'x'))?.status, 'resumed');
  });

  it('adopts the new id when a run is stopped again after its marker was lost', async () => {
    const first = trip(orgA);
    await insertTrip(first);
    const again = { ...first, publicId: randomUUID() };
    assert.equal(await insertTrip(again), true);
    assert.equal((await getTrip(orgA, again.publicId))?.status, 'open');
    assert.equal(await getTrip(orgA, first.publicId), null);
  });

  it('keeps one live row per run and rule and counts repeat hits', async () => {
    const t = trip(orgA, { mode: 'alert_only' });
    assert.equal(await insertTrip(t), true);
    assert.equal(await insertTrip({ ...t, publicId: randomUUID() }), false);
    assert.equal((await getTrip(orgA, t.publicId))?.hit_count, 2);
  });

  it('reports an expired trip as expired and allows a new one', async () => {
    const t = trip(orgA, { expiresAt: new Date(Date.now() - 1000) });
    await insertTrip(t);
    assert.equal((await getTrip(orgA, t.publicId))?.status, 'expired');
    assert.ok(!(await listTrips(orgA, 'open')).some((r) => r.id === t.publicId));
    assert.equal(await decideTrip(orgA, t.publicId, 'resumed', 'x'), null);
    assert.equal(await insertTrip({ ...t, publicId: randomUUID(), expiresAt: new Date(Date.now() + 60_000) }), true);
  });

  it('marks alert_only trips flagged, and they cannot be decided', async () => {
    const t = trip(orgA, { mode: 'alert_only' });
    await insertTrip(t);
    assert.equal((await getTrip(orgA, t.publicId))?.status, 'flagged');
    assert.equal(await decideTrip(orgA, t.publicId, 'resumed', 'x'), null);
  });

  it('decides an open trip once, and extends a killed one by a day', async () => {
    const t = trip(orgA);
    await insertTrip(t);
    const row = await decideTrip(orgA, t.publicId, 'killed', 'admin@x');
    assert.equal(row?.status, 'killed');
    assert.equal(row?.decided_by, 'admin@x');
    assert.ok(new Date(row!.expires_at).getTime() > Date.now() + 86_000_000);
    assert.equal(await decideTrip(orgA, t.publicId, 'resumed', 'x'), null);
  });

  it('never shows or changes another organization’s trip', async () => {
    const t = trip(orgA);
    await insertTrip(t);
    assert.equal(await getTrip(orgB, t.publicId), null);
    assert.equal((await listTrips(orgB)).length, 0);
    assert.equal(await decideTrip(orgB, t.publicId, 'killed', 'intruder'), null);
    assert.equal((await getTrip(orgA, t.publicId))?.status, 'open');
    assert.equal(await getTrip(orgA, 'not-a-uuid'), null);
  });

  it('links the synced agent session of the same organization only', async () => {
    const runId = randomUUID();
    const t = trip(orgA, { runId });
    await insertTrip(t);
    const addSession = async (org: string, branch: string) => {
      const repo = (await getPool().query(`INSERT INTO code_repositories (organization_id, project_key, name) VALUES ($1,$2,'demo-repo') RETURNING id`, [org, randomUUID()])).rows[0].id;
      await getPool().query(
        `INSERT INTO agent_sessions (organization_id, repository_id, agent, session_id, branch, state, started_at, last_event_at)
         VALUES ($1,$2,'claude-code',$3,$4,'active',now(),now())`, [org, repo, runId, branch]);
    };
    await addSession(orgB, 'other-org-branch');
    assert.equal((await getTrip(orgA, t.publicId))?.session, null);
    await addSession(orgA, 'feat/mine');
    const s = (await getTrip(orgA, t.publicId))?.session;
    assert.equal(s?.branch, 'feat/mine');
    assert.equal(s?.repository, 'demo-repo');
  });

  it('records an audit decision and one alert for a new trip only', async () => {
    const org = orgB;
    const t = trip(org, { mode: 'alert_only' });
    dbTripSink.opened(t);
    await until(async () => (await getPool().query('SELECT 1 FROM budget_alerts WHERE organization_id = $1', [org])).rowCount);
    dbTripSink.opened({ ...t, publicId: randomUUID() });
    await new Promise((r) => setTimeout(r, 400));
    const alerts = (await getPool().query('SELECT severity FROM budget_alerts WHERE organization_id = $1', [org])).rows;
    assert.deepEqual(alerts.map((a) => a.severity), ['warn']);
    const decisions = await until(async () => {
      const r = (await getPool().query(`SELECT decision FROM policy_audit_log WHERE organization_id = $1 AND kind = 'breaker'`, [org])).rows;
      return r.length ? r : null;
    });
    assert.deepEqual(decisions.map((d) => d.decision), ['would_trip']);
  });
});
