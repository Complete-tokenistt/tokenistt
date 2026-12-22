import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBreaker, type Breaker, type CheckResult } from '../services/breaker/engine.js';
import { MemoryRunStore, type RunStore } from '../services/breaker/store.js';
import { DEFAULT_SETTINGS, type Mode, type Settings, type Thresholds } from '../services/breaker/types.js';
import type { NewTrip } from '../services/breaker/trips.js';
import type { TripRow } from '../services/breaker/repo.js';

const only = (t: Partial<Thresholds>): Thresholds => ({ ...DEFAULT_SETTINGS.thresholds, ...t });

function harness(opts: { mode?: Mode; thresholds?: Partial<Thresholds> } = {}) {
  let now = 1_000_000;
  const settings: Settings = { mode: opts.mode ?? 'enforce', cooldownSeconds: 900, thresholds: only(opts.thresholds ?? {}) };
  const opened: NewTrip[] = [];
  const hits: string[] = [];
  const store = new MemoryRunStore(() => now);
  const breaker = createBreaker({
    store: () => store,
    loadSettings: async () => settings,
    sink: { opened: (t) => opened.push(t), hit: (_o, id) => hits.push(id) },
  });
  return { breaker, opened, hits, settings, pass: (sec: number) => { now += sec * 1000; } };
}

let n = 0;
const turn = () => {
  const id = `t${++n}`;
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '1 failing' }] },
  ];
};
const loop = (k: number) => ({ model: 'm', messages: [{ role: 'user', content: 'fix it' }, ...Array.from({ length: k }, turn).flat()] });
const ask = (text: string) => ({ model: 'm', messages: [{ role: 'user', content: text }] });
let unique = 0;
const fresh = () => ask(`q${++unique}`);

const check = (b: Breaker, body: unknown, run = 'r1', org = 1n, key = 7n) =>
  b.check({ auth: { organizationId: org, virtualKeyId: key }, headers: { 'x-tokenistt-run': run }, body, requestId: 'req' });
const obs = (over: Partial<Parameters<Breaker['observe']>[0]> = {}) =>
  ({ orgId: '1', keyId: '7', runId: 'r1', freshTokens: 0, costUsd: 0, priced: true, failed: false, ...over });
const asRow = (t: NewTrip) => ({ id: t.publicId, virtual_key_id: t.virtualKeyId, run_id: t.runId, rule: t.rule, scope: t.scope, evidence: t.evidence }) as unknown as TripRow;
const blocked = (r: CheckResult) => {
  assert.equal(r.action, 'block', JSON.stringify(r));
  return r as Extract<CheckResult, { action: 'block' }>;
};

describe('breaker engine: detection', () => {
  it('warns from 3 identical turns and blocks at 5', async () => {
    const h = harness();
    assert.equal((await check(h.breaker, loop(2))).action, 'allow');
    for (const k of [3, 4]) assert.equal((await check(h.breaker, loop(k))).action, 'flag');
    assert.equal(h.opened.length, 0);
    const r = blocked(await check(h.breaker, loop(5)));
    assert.equal(r.rule, 'tool_loop');
    assert.match(r.reason, /`Bash`.*5 times/);
    assert.match(r.reason, /Resume or kill it on the Agent runs page\.$/);
    assert.equal(h.opened.length, 1);
  });

  it('keeps a tripped run blocked and records it once', async () => {
    const h = harness();
    const first = blocked(await check(h.breaker, loop(5)));
    const second = blocked(await check(h.breaker, fresh()));
    assert.equal(second.tripId, first.tripId);
    assert.equal(h.opened.length, 1);
    assert.deepEqual(h.hits, [first.tripId]);
  });

  it('does not touch other runs, keys or organizations', async () => {
    const h = harness();
    await check(h.breaker, loop(5));
    assert.equal((await check(h.breaker, fresh(), 'r2')).action, 'allow');
    assert.equal((await check(h.breaker, fresh(), 'r1', 1n, 8n)).action, 'allow');
    assert.equal((await check(h.breaker, fresh(), 'r1', 2n, 7n)).action, 'allow');
  });

  it('lets a client retry the same request a few times', async () => {
    const h = harness();
    const body = ask('same');
    for (let i = 0; i < 3; i++) assert.equal((await check(h.breaker, body)).action, 'allow');
  });

  it('blocks the eighth identical request within a minute', async () => {
    const h = harness();
    const body = ask('same');
    for (let i = 0; i < 7; i++) assert.equal((await check(h.breaker, body)).action, 'allow');
    assert.equal(blocked(await check(h.breaker, body)).rule, 'repeat_request');
  });

  it('flags without blocking in alert_only, recording once', async () => {
    const h = harness({ mode: 'alert_only' });
    for (let i = 0; i < 2; i++) {
      const r = await check(h.breaker, loop(5));
      assert.equal(r.action, 'flag');
    }
    assert.equal(h.opened.length, 1);
    assert.equal(h.opened[0].mode, 'alert_only');
    assert.equal((await check(h.breaker, fresh())).action, 'allow');
  });

  it('does nothing when off', async () => {
    const h = harness({ mode: 'off' });
    assert.equal((await check(h.breaker, loop(9))).action, 'allow');
    assert.equal(h.opened.length, 0);
  });

  it('limits velocity per run', async () => {
    const h = harness({ thresholds: { velocity: 3 } });
    for (let i = 0; i < 3; i++) assert.equal((await check(h.breaker, fresh())).action, 'allow');
    assert.equal(blocked(await check(h.breaker, fresh())).rule, 'velocity');
  });

  it('limits velocity per key at three times the run limit, so new run ids do not escape', async () => {
    const h = harness({ thresholds: { velocity: 3 } });
    for (let i = 0; i < 9; i++) assert.equal((await check(h.breaker, fresh(), `a${i}`)).action, 'allow');
    assert.equal(blocked(await check(h.breaker, fresh(), 'a9')).rule, 'velocity');
    assert.equal(h.opened[0].scope, 'key');
    blocked(await check(h.breaker, fresh(), 'brand-new'));
  });

  it('trips on token burn counted after the response', async () => {
    const h = harness({ thresholds: { token_burn: 1000 } });
    await check(h.breaker, fresh());
    await h.breaker.observe(obs({ freshTokens: 1000 }));
    assert.equal(blocked(await check(h.breaker, fresh())).rule, 'token_burn');
  });

  it('trips on run cost and marks unpriced runs as incomplete', async () => {
    const h = harness({ thresholds: { run_cost: 5 } });
    await h.breaker.observe(obs({ costUsd: 3, priced: false }));
    await h.breaker.observe(obs({ costUsd: 3 }));
    assert.equal(blocked(await check(h.breaker, fresh())).rule, 'run_cost');
    assert.equal(h.opened[0].snapshot.costUsd, 6);
    assert.equal(h.opened[0].snapshot.costComplete, false);
  });

  it('trips on consecutive failures only', async () => {
    const a = harness();
    for (let i = 0; i < 6; i++) await a.breaker.observe(obs({ failed: true }));
    assert.equal(blocked(await check(a.breaker, fresh())).rule, 'error_storm');
    const b = harness();
    for (let i = 0; i < 11; i++) await b.breaker.observe(obs({ failed: i !== 5 }));
    assert.equal((await check(b.breaker, fresh())).action, 'allow');
  });

  it('limits run length', async () => {
    const h = harness({ thresholds: { run_length: 2 } });
    await check(h.breaker, fresh());
    await check(h.breaker, fresh());
    assert.equal(blocked(await check(h.breaker, fresh())).rule, 'run_length');
  });

  it('never trips a disabled rule', async () => {
    const h = harness({ thresholds: { tool_loop: null, tool_loop_warn: null } });
    assert.equal((await check(h.breaker, loop(20))).action, 'allow');
  });

  it('does not treat embeddings requests, which have no messages, as repeats', async () => {
    const h = harness({ thresholds: { run_length: 2 } });
    for (let i = 0; i < 20; i++) assert.equal((await check(h.breaker, { model: 'e', input: `text ${i}` })).action, 'allow');
  });

  it('records one trip when many requests trip at once', async () => {
    const h = harness();
    const all = await Promise.all(Array.from({ length: 20 }, () => check(h.breaker, loop(5))));
    const ids = new Set(all.map((r) => blocked(r).tripId));
    assert.equal(ids.size, 1);
    assert.equal(h.opened.length, 1);
  });
});

describe('breaker engine: resume, kill, cooldown', () => {
  it('allows the same history after a loop is resumed, until five more repeats', async () => {
    const h = harness();
    blocked(await check(h.breaker, loop(5)));
    await h.breaker.resume(asRow(h.opened[0]), '1');
    assert.notEqual((await check(h.breaker, loop(5))).action, 'block');
    assert.notEqual((await check(h.breaker, loop(9))).action, 'block');
    assert.equal(blocked(await check(h.breaker, loop(10))).rule, 'tool_loop');
  });

  it('grants one more cost allowance on resume', async () => {
    const h = harness({ thresholds: { run_cost: 5 } });
    await h.breaker.observe(obs({ costUsd: 6 }));
    await h.breaker.resume(asRow(h.opened[0]), '1');
    assert.equal((await check(h.breaker, fresh())).action, 'allow');
    await h.breaker.observe(obs({ costUsd: 3 }));
    assert.equal((await check(h.breaker, fresh())).action, 'allow');
    await h.breaker.observe(obs({ costUsd: 1 }));
    assert.equal(blocked(await check(h.breaker, fresh())).rule, 'run_cost');
  });

  it('restarts the velocity window on resume', async () => {
    const h = harness({ thresholds: { velocity: 2 } });
    await check(h.breaker, fresh());
    await check(h.breaker, fresh());
    blocked(await check(h.breaker, fresh()));
    await h.breaker.resume(asRow(h.opened[0]), '1');
    assert.equal((await check(h.breaker, fresh())).action, 'allow');
  });

  it('keeps a killed run blocked past the cooldown and says it was killed', async () => {
    const h = harness();
    blocked(await check(h.breaker, loop(5)));
    await h.breaker.kill(asRow(h.opened[0]), '1');
    h.pass(3600);
    assert.match(blocked(await check(h.breaker, fresh())).reason, /^This run was killed\. /);
  });

  it('releases an unanswered trip after the cooldown', async () => {
    const h = harness();
    blocked(await check(h.breaker, loop(5)));
    h.pass(901);
    assert.equal((await check(h.breaker, fresh())).action, 'allow');
  });
});

describe('breaker engine: healthy traffic is left alone', () => {
  const unnamed = (b: Breaker, body: unknown) =>
    b.check({ auth: { organizationId: 1n, virtualKeyId: 7n }, headers: {}, body, requestId: 'req' });

  it('does not apply per-run volume limits to traffic that names no run', async () => {
    const h = harness({ thresholds: { velocity: 3, run_length: 2, run_cost: 1, error_storm: 2, token_burn: 100 } });
    for (let i = 0; i < 8; i++) assert.equal((await unnamed(h.breaker, fresh())).action, 'allow', `request ${i}`);
    for (let i = 0; i < 4; i++) await h.breaker.observe(obs({ runId: 'key-7', failed: true, costUsd: 2, freshTokens: 40 }));
    assert.equal((await unnamed(h.breaker, fresh())).action, 'allow');
    assert.equal(h.opened.length, 0);
    assert.equal(blocked(await unnamed(h.breaker, fresh())).rule, 'velocity', 'the per-key limit still applies (3 x 3)');
    assert.equal(h.opened[0].scope, 'key');
  });

  it('still catches a tool loop in traffic that names no run', async () => {
    const h = harness();
    assert.equal((await unnamed(h.breaker, loop(5))).action, 'block');
  });

  it('does not count a client retry as a repeated request', async () => {
    const h = harness();
    const body = ask('same');
    const retry = () => h.breaker.check({ auth: { organizationId: 1n, virtualKeyId: 7n }, headers: { 'x-tokenistt-run': 'r1', 'x-stainless-retry-count': '2' }, body, requestId: 'req' });
    for (let i = 0; i < 12; i++) assert.equal((await retry()).action, 'allow');
  });

  it('neither counts nor resets the error streak on a temporary provider error', async () => {
    const a = harness();
    for (let i = 0; i < 12; i++) await a.breaker.observe(obs({ failed: true, transient: true }));
    assert.equal((await check(a.breaker, fresh())).action, 'allow');
    const b = harness();
    for (let i = 0; i < 5; i++) await b.breaker.observe(obs({ failed: true }));
    await b.breaker.observe(obs({ failed: true, transient: true }));
    await b.breaker.observe(obs({ failed: true }));
    assert.equal((await check(b.breaker, fresh())).action, 'block');
  });
});

describe('breaker engine: slow dependencies', () => {
  const sink = { opened: () => {}, hit: () => {} };

  it('asks for settings once while they hang, and not again until the cache expires', async () => {
    let loads = 0;
    const b = createBreaker({ store: () => new MemoryRunStore(), sink, loadSettings: () => { loads++; return new Promise<Settings>(() => {}); } });
    await Promise.all(Array.from({ length: 10 }, (_, i) => check(b, fresh(), `s${i}`)));
    const t = Date.now();
    await check(b, fresh(), 'later');
    assert.equal(loads, 1);
    assert.ok(Date.now() - t < 100, 'a later request must not wait again');
  });

  it('gives up on a slow store after one overall deadline', async () => {
    const inner = new MemoryRunStore();
    const store = new Proxy(inner, {
      get: (target, name) => async (...args: unknown[]) => {
        await new Promise((r) => setTimeout(r, 200));
        return (target as any)[name](...args);
      },
    }) as RunStore;
    const b = createBreaker({ store: () => store, sink, loadSettings: async () => ({ ...DEFAULT_SETTINGS, mode: 'enforce' }) });
    const t = Date.now();
    assert.equal((await check(b, fresh())).action, 'allow');
    assert.ok(Date.now() - t < 450, `took ${Date.now() - t} ms`);
  });

  it('leaves no block behind when claiming the marker times out after it was written', async () => {
    const inner = new MemoryRunStore();
    let failOnce = true;
    const store = new Proxy(inner, {
      get: (target, name) => async (...args: unknown[]) => {
        const out = await (target as any)[name](...args);
        if (name === 'setIfAbsent' && failOnce) { failOnce = false; throw new Error('Redis timed out'); }
        return out;
      },
    }) as RunStore;
    const opened: NewTrip[] = [];
    const b = createBreaker({ store: () => store, sink: { opened: (t) => opened.push(t), hit: () => {} }, loadSettings: async () => ({ ...DEFAULT_SETTINGS, mode: 'enforce' }) });
    assert.equal((await check(b, loop(5))).action, 'allow');
    assert.equal(opened.length, 0);
    assert.equal((await check(b, fresh())).action, 'allow', 'a block with no record could never be resumed');
  });
});

describe('breaker engine: fails open', () => {
  const broken = new Proxy({}, { get: () => async () => { throw new Error('store down'); } }) as RunStore;
  const sink = { opened: () => {}, hit: () => {} };

  it('allows when the store fails', async () => {
    const b = createBreaker({ store: () => broken, loadSettings: async () => DEFAULT_SETTINGS, sink });
    assert.equal((await check(b, loop(9))).action, 'allow');
    await b.observe(obs({ failed: true }));
  });

  it('uses the defaults when settings cannot be loaded, which never block', async () => {
    const b = createBreaker({ store: () => new MemoryRunStore(), loadSettings: async () => { throw new Error('db down'); }, sink });
    assert.notEqual((await check(b, loop(9))).action, 'block');
  });

  it('survives a null body', async () => {
    const h = harness();
    assert.equal((await check(h.breaker, null)).action, 'allow');
  });
});
