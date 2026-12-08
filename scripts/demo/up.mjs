#!/usr/bin/env node
/**
 * One command for the whole demo:   npm run demo   (add -- --reset to start from an empty demo database)
 *
 * Starts Postgres and Redis (Docker), a separate `tokenistt_demo` database with clearly synthetic sample
 * data, the fake Anthropic upstream, the gateway and the dashboard, creates a demo API key and turns the
 * runaway breaker to "enforce". Ctrl+C stops what it started (the Docker containers keep running).
 *
 * It uses its own ports (3100 gateway, 3101 dashboard, 4600 fake upstream) so nothing on 3000 gets in the way.
 * The secrets below are fixed, local-only demo values. Never use this script to serve anyone else.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, createWriteStream } from 'node:fs';
import net from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startFakeAnthropic } from './fake-anthropic.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const state = join(root, '.demo');
mkdirSync(state, { recursive: true });

const PORTS = { gateway: 3100, dashboard: 3101, fake: 4600 };
const GATEWAY = `http://127.0.0.1:${PORTS.gateway}`;
const DASHBOARD = `http://127.0.0.1:${PORTS.dashboard}`;
const ADMIN_DB = 'postgres://tokenistt:tokenistt@localhost:5433/tokenistt';
const DEMO_DB = 'postgres://tokenistt:tokenistt@localhost:5433/tokenistt_demo';
const REDIS_URL = 'redis://localhost:6380/5';
const SECRETS = {
  ADMIN_SECRET: 'demo-only-admin-secret-0123456789abcdef',
  JWT_SECRET: 'demo-only-jwt-secret-0123456789abcdef0123456789',
  MASTER_KEY: 'demo-only-master-key-0123456789abcdef0123456789',
  ENCRYPTION_KEY: 'demo-only-encryption-key-0123456789abcdef012345',
};
const reset = process.argv.includes('--reset');
const rebuild = !process.argv.includes('--no-build');
const children = [];

const say = (m) => console.log(`\x1b[36m▸\x1b[0m ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(label, command, env = {}, cwd = root) {
  const r = spawnSync(command, { cwd, env: { ...process.env, ...env }, shell: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${label} failed:\n${(r.stdout + r.stderr).slice(-2000)}`);
}

function start(name, command, env, cwd) {
  const log = createWriteStream(join(state, `${name}.log`));
  const child = spawn(command, { cwd, env: { ...process.env, ...env }, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log, { end: false });
  child.on('exit', (code) => {
    if (!stopping) console.error(`\x1b[31m${name} exited (${code}). See .demo/${name}.log\x1b[0m`);
  });
  children.push(child);
}

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const c of children) {
    // shell: true means the real server is a grandchild; take the whole tree down
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else c.kill('SIGTERM');
  }
}
process.on('SIGINT', () => { stop(); process.exit(0); });
process.on('SIGTERM', () => { stop(); process.exit(0); });
process.on('exit', stop);

const free = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, () => s.close(() => resolve(true)));
});

async function waitFor(label, url, seconds = 120) {
  for (let i = 0; i < seconds * 2; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(30_000) })).ok) return; } catch { /* still starting */ }
    await sleep(500);
  }
  throw new Error(`${label} did not come up at ${url}. Check the logs in .demo/`);
}

async function database() {
  const admin = new pg.Client({ connectionString: ADMIN_DB });
  await admin.connect();
  try {
    if (reset) await admin.query('DROP DATABASE IF EXISTS tokenistt_demo WITH (FORCE)');
    const exists = await admin.query(`SELECT 1 FROM pg_database WHERE datname = 'tokenistt_demo'`);
    if (!exists.rowCount) await admin.query('CREATE DATABASE tokenistt_demo');
  } finally {
    await admin.end();
  }
  run('migrate', 'npm run migrate -w packages/db', { DATABASE_URL: DEMO_DB, AUTH_MODE: 'open' });
  const db = new pg.Client({ connectionString: DEMO_DB });
  await db.connect();
  const rows = (await db.query('SELECT count(*)::int AS n FROM transactions WHERE organization_id = 1')).rows[0].n;
  await db.end();
  if (rows === 0) {
    say('Loading synthetic sample data');
    run('seed', 'node packages/db/seed-demo.mjs', { DATABASE_URL: DEMO_DB, SEED_ORG_ID: '1' });
  }
}

async function admin(method, path, body) {
  const res = await fetch(`${GATEWAY}/v1/admin${path}?organization_id=1`, {
    method, headers: { 'content-type': 'application/json', 'x-admin-secret': SECRETS.ADMIN_SECRET }, body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function main() {
  for (const [name, port] of Object.entries(PORTS)) {
    if (!(await free(port))) throw new Error(`Port ${port} (${name}) is already in use. Stop whatever holds it and try again.`);
  }
  say('Starting Postgres and Redis (Docker)');
  run('docker', 'npm run dev:deps');
  say('Preparing the demo database');
  await database();
  await startFakeAnthropic(PORTS.fake);
  say(`Fake Anthropic upstream on :${PORTS.fake} (SIMULATED, no real model)`);

  say('Starting the gateway');
  start('gateway', 'node --import tsx src/server.ts', {
    ...SECRETS, PORT: String(PORTS.gateway), GATEWAY_HOST: '127.0.0.1', DATABASE_URL: DEMO_DB, REDIS_URL, MOCK_PROVIDER: '1', DEFAULT_PROVIDER: 'mock', NODE_ENV: 'development',
    TOKENISTT_SIMULATED_TRAFFIC: '1',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORTS.fake}`, ANTHROPIC_API_KEY: 'fake-demo-key', OPENAI_API_KEY: '',
    TX_QUEUE_FILE: join(state, 'tx-queue.jsonl'), AUDIT_QUEUE_FILE: join(state, 'audit-queue.jsonl'),
  }, join(root, 'apps', 'gateway'));
  await waitFor('Gateway', `${GATEWAY}/health`);

  const key = await admin('POST', '/keys', { name: `demo-agent-${Date.now().toString(36)}`, provider: 'anthropic' });
  await admin('PATCH', '/breaker/settings', { mode: 'enforce' });
  const dashEnv = { ...SECRETS, AUTH_MODE: 'open', TOKENISTT_EXHIBITION: '1', NEXT_PUBLIC_EXPERIMENTAL: '1', OPEN_ORG_ID: '1', GATEWAY_URL: GATEWAY, PUBLIC_GATEWAY_URL: GATEWAY, DATABASE_URL: DEMO_DB };
  const dashDir = join(root, 'apps', 'dashboard');
  if (rebuild) {
    say('Building the dashboard (about a minute; skip next time with: npm run demo -- --no-build)');
    run('dashboard build', 'npx next build', dashEnv, dashDir);
  }
  say('Starting the dashboard');
  start('dashboard', `npx next start -H 127.0.0.1 -p ${PORTS.dashboard}`, { ...dashEnv, TOKENISTT_BREAKER_DEMO_KEY: key.token }, dashDir);
  await waitFor('Dashboard', `${DASHBOARD}/api/gateway/breaker/settings`);

  writeFileSync(join(state, 'env.json'), JSON.stringify({ gatewayUrl: GATEWAY, dashboardUrl: DASHBOARD, apiKey: key.token }, null, 2));

  console.log(`
\x1b[32;1mDemo is ready.\x1b[0m  Breaker mode: enforce

  Start here    ${DASHBOARD}/demo
  Agent runs    ${DASHBOARD}/runs
  Gateway       ${GATEWAY}
  Logs          .demo/gateway.log, .demo/dashboard.log

  Second terminal:
    npm run demo:agent                        two simulated agents, one gets stuck

  Point the tokenistt CLI at this demo (PowerShell):
    $env:TOKENISTT_API_URL='${GATEWAY}'; $env:TOKENISTT_ADMIN_SECRET='${SECRETS.ADMIN_SECRET}'; $env:TOKENISTT_ORG_ID='1'
    tokenistt breaker watch

  Press Ctrl+C here to stop.
`);
}

main().catch((err) => {
  console.error(`\x1b[31m${err.message}\x1b[0m`);
  stop();
  process.exit(1);
});
