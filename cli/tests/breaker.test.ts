import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { watchTrips, type Trip } from '../src/commands/breaker.js';
import { CHECKS } from '../src/services/doctor.js';
import { fakeGateway, gitRepo } from './helpers.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

const trip = (over: Partial<Trip> = {}): Trip => ({
  id: 'aaaaaaaa-1111-4222-8333-444444444444', run_id: 'run-1', rule: 'tool_loop', scope: 'run', status: 'open',
  reason: 'Tokenistt stopped this run: `Bash` returned the same result 5 times in a row. Resume or kill it on the Agent runs page.',
  snapshot: { requests: 6, tokens: 2200, costUsd: 0, costComplete: false }, hit_count: 1, tripped_at: '2026-12-01T10:00:00Z', decided_by: null, ...over,
});

/** The fake gateway runs in this process, so the CLI has to run without blocking it. */
function run(cwd: string, args: string[], url: string): Promise<{ code: number; out: string; err: string }> {
  const main = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.ts');
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--import', tsx, main, ...args], {
      cwd,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_COLOR: '1', TOKENISTT_CONFIG_DIR: join(cwd, '.test-config'), TOKENISTT_API_URL: url, TOKENISTT_ADMIN_SECRET: 's'.repeat(32), TOKENISTT_ORG_ID: '1' },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    p.stdin.end();
  });
}

async function env(extra: Record<string, { status?: number; json?: unknown }> = {}) {
  const t = gitRepo({ 'a.ts': 'x' });
  const gw = await fakeGateway({
    'GET /v1/admin/breaker/trips': { json: [trip(), trip({ id: 'b', run_id: 'run-2', status: 'resumed' })] },
    'GET /v1/admin/breaker/settings': { json: { mode: 'enforce', cooldownSeconds: 900, thresholds: { tool_loop: 5 } } },
    'POST /v1/admin/breaker/trips/aaaaaaaa-1111-4222-8333-444444444444/resume': { json: trip({ status: 'resumed' }) },
    'POST /v1/admin/breaker/trips/aaaaaaaa-1111-4222-8333-444444444444/kill': { json: trip({ status: 'killed' }) },
    'PATCH /v1/admin/breaker/settings': { json: { mode: 'enforce', cooldownSeconds: 900, thresholds: {} } },
    ...extra,
  });
  cleanups.push(t.cleanup, gw.close);
  return { cwd: t.dir, gw, cli: (...args: string[]) => run(t.dir, ['breaker', ...args], gw.url) };
}
const ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const writes = (gw: { requests: Array<{ method: string }> }) => gw.requests.filter((r) => r.method !== 'GET');

describe('tokenistt breaker', () => {
  it('lists trips as JSON and filters by status', async () => {
    const e = await env();
    const r = await e.cli('list', '--json');
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out)[0].run_id, 'run-1');
    await e.cli('list', '--status', 'open');
    assert.ok(e.gw.requests.some((q) => q.search === '?status=open'));
  });

  it('shows the mode and how many runs wait', async () => {
    const e = await env();
    const r = await e.cli('status');
    assert.match(r.out, /enforce/);
    assert.match(r.out, /1 stopped/);
  });

  it('resumes a run', async () => {
    const e = await env();
    const r = await e.cli('resume', ID);
    assert.equal(r.code, 0, r.err);
    assert.equal(writes(e.gw)[0]?.method, 'POST');
    assert.match(r.out, /Resumed run-1/);
  });

  it('will not kill or change mode without a yes', async () => {
    const e = await env();
    assert.equal((await e.cli('kill', ID)).code, 2);
    assert.equal((await e.cli('mode', 'enforce')).code, 2);
    assert.equal(writes(e.gw).length, 0);
    assert.equal((await e.cli('kill', ID, '--yes')).code, 0);
    assert.equal((await e.cli('mode', 'enforce', '--yes')).code, 0);
    assert.deepEqual(JSON.parse(e.gw.requests.find((q) => q.method === 'PATCH')!.body), { mode: 'enforce' });
  });

  it('rejects an unknown mode', async () => {
    const e = await env();
    assert.equal((await e.cli('mode', 'nonsense', '--yes')).code, 2);
    assert.equal(writes(e.gw).length, 0);
  });

  it('explains a gateway without a breaker, and passes a conflict through', async () => {
    const old = await env({ 'GET /v1/admin/breaker/settings': { status: 404, json: { error: { message: 'Not found' } } } });
    assert.match((await old.cli('status')).err, /missing this endpoint/);
    const gone = await env({ [`POST /v1/admin/breaker/trips/${ID}/resume`]: { status: 409, json: { error: { message: 'This trip is no longer open.' } } } });
    assert.match((await gone.cli('resume', ID)).err, /no longer open/);
  });

  it('watch prints each new trip once, survives an error, and strips control characters', async () => {
    const polls: Array<() => Trip[]> = [
      () => [trip()],
      () => { throw new Error('gateway down'); },
      () => [trip({ id: 'second', run_id: 'run-\u001b[2J2' }), trip()],
    ];
    const lines: string[] = [];
    const warnings: string[] = [];
    let n = 0;
    await watchTrips(async () => polls[n++]!(), (l) => lines.push(l), (w) => warnings.push(w), { polls: polls.length, sleep: async () => {} });
    const text = lines.join('\n');
    assert.equal(text.split('run-1').length - 1, 1);
    assert.match(text, /run-\[2J2/);
    assert.ok(!text.includes('\u001b'));
    assert.equal(warnings.length, 1);
  });
});

describe('doctor: runaway breaker', () => {
  const check = async (get: () => Promise<unknown>, creds = true) =>
    CHECKS.at(-1)!({ client: { hasManagementCredentials: creds, get } } as never);

  it('reports the mode', async () => {
    const r = await check(async () => ({ mode: 'alert_only' }));
    assert.equal(r?.status, 'ok');
    assert.match(r!.detail, /alert_only/);
  });

  it('only warns when the gateway has no breaker', async () => {
    const { ApiError } = await import('../src/core/errors.js');
    assert.equal((await check(async () => { throw new ApiError('Not found', 404); }))?.status, 'warn');
  });

  it('is skipped without management credentials', async () => {
    assert.equal((await check(async () => ({}), false))?.status, 'skip');
  });
});
