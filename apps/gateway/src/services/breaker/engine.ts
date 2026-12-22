/**
 * The breaker: check a request before it reaches a provider, count it afterwards, and hold a tripped run.
 * Everything on the request path fails open.
 */
import { randomUUID } from 'node:crypto';
import { detectToolLoop, requestFingerprint, type ToolLoop } from './detectors.js';
import { resolveRunId } from './runId.js';
import type { RunStore } from './store.js';
import type { RunTotals, TripRow } from './repo.js';
import type { TripSink } from './trips.js';
import { DEFAULT_SETTINGS, KEY_SCOPE_MULTIPLIER, KILL_SECONDS, type Rule, type Settings } from './types.js';

export interface BreakerSubject {
  organizationId: bigint;
  virtualKeyId: bigint;
}

export interface CheckInput {
  auth: BreakerSubject;
  headers: Record<string, unknown>;
  body: unknown;
  requestId: string;
}

export type CheckResult =
  | { action: 'allow'; runId: string }
  | { action: 'flag'; runId: string; rule: Rule }
  | { action: 'block'; runId: string; rule: Rule; tripId: string; reason: string };

export interface Observation {
  orgId: string;
  keyId: string;
  runId: string;
  /** Input plus output tokens, cache reads excluded. */
  freshTokens: number;
  costUsd: number;
  priced: boolean;
  failed: boolean;
  /** A provider rate limit or overload: clients retry these, so they say nothing about the run. */
  transient?: boolean;
}

export interface Breaker {
  check(i: CheckInput): Promise<CheckResult>;
  observe(o: Observation): Promise<void>;
  resume(t: TripRow, orgId: string): Promise<void>;
  kill(t: TripRow, orgId: string): Promise<void>;
  invalidateSettings(orgId: string): void;
}

interface Marker {
  tripId: string;
  rule: Rule;
  reason: string;
}

/** What one rule found. */
interface Finding {
  rule: Rule;
  scope: 'run' | 'key';
  reason: string;
  evidence: Record<string, unknown>;
}

const RUN_TTL = 86_400;
const MINUTE = 60;
const BURN_WINDOW = 300;
const SETTINGS_TIMEOUT_MS = 500;
/** Most a check may spend on the run store, however many round trips it takes. */
const CHECK_DEADLINE_MS = 300;
const NEXT_STEP = 'Resume or kill it on the Agent runs page.';

const keys = (org: string, key: string, run: string) => {
  const p = `breaker:${org}:${key}:`;
  return {
    runMarker: `${p}open:run:${run}`,
    keyMarker: `${p}open:key`,
    flag: (scope: string, rule: Rule) => `${p}flag:${scope}:${scope === 'run' ? run : ''}:${rule}`,
    requests: `${p}req:${run}`,
    keyRequests: `${p}kreq`,
    repeat: (fingerprint: string) => `${p}fp:${run}:${fingerprint}`,
    length: `${p}len:${run}`,
    burn: `${p}burn:${run}`,
    keyBurn: `${p}kburn`,
    tokens: `${p}tok:${run}`,
    cost: `${p}cost:${run}`,
    unpriced: `${p}unpriced:${run}`,
    errors: `${p}err:${run}`,
    ack: (signature: string) => `${p}ack:${run}:${signature}`,
    grant: (rule: Rule) => `${p}grant:${run}:${rule}`,
  };
};
type Keys = ReturnType<typeof keys>;

const runOf = (runId: string) => ({ action: 'allow' as const, runId });
/** The id resolveRunId gives traffic that names no run: everything on the key. */
const unnamedRun = (virtualKeyId: string) => `key-${virtualKeyId}`;

function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
const loopReason = (loop: ToolLoop) =>
  `Tokenistt stopped this run: \`${loop.toolNames.join('`, `')}\` returned the same result ${loop.count} times in a row.`;

export function createBreaker(deps: {
  store: () => RunStore;
  loadSettings: (orgId: string) => Promise<Settings>;
  sink: TripSink;
  settingsTtlMs?: number;
  newId?: () => string;
}): Breaker {
  const ttl = deps.settingsTtlMs ?? 5000;
  const newId = deps.newId ?? randomUUID;
  const cache = new Map<string, { at: number; value: Settings }>();

  const loading = new Map<string, Promise<Settings>>();

  async function settingsFor(orgId: string): Promise<Settings> {
    const hit = cache.get(orgId);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    let load = loading.get(orgId);
    if (!load) {
      load = within(SETTINGS_TIMEOUT_MS, 'settings', deps.loadSettings(orgId))
        // the last known settings, else the defaults, which only alert
        .catch(() => hit?.value ?? DEFAULT_SETTINGS)
        .then((value) => {
          // cached even when it is the fallback, so a hanging database is not asked on every request
          cache.set(orgId, { at: Date.now(), value });
          return value;
        })
        .finally(() => loading.delete(orgId));
      loading.set(orgId, load);
    }
    return load;
  }

  async function totals(store: RunStore, k: Keys): Promise<RunTotals> {
    const [requests, tokens, cost, unpriced] = await Promise.all([k.length, k.tokens, k.cost, k.unpriced].map((key) => store.get(key)));
    return { requests: Number(requests ?? 0), tokens: Number(tokens ?? 0), costUsd: Number(cost ?? 0), costComplete: !unpriced };
  }

  const marker = async (store: RunStore, key: string): Promise<Marker | null> => {
    const raw = await store.get(key);
    return raw ? (JSON.parse(raw) as Marker) : null;
  };

  /** Records a finding once. In enforce mode the run (or key) is held from here on. */
  async function trip(store: RunStore, k: Keys, who: { org: string; key: string; run: string }, s: Settings, f: Finding): Promise<CheckResult> {
    const enforce = s.mode === 'enforce';
    const reason = `${f.reason} ${NEXT_STEP}`;
    const mine: Marker = { tripId: newId(), rule: f.rule, reason };
    const slot = !enforce ? k.flag(f.scope, f.rule) : f.scope === 'run' ? k.runMarker : k.keyMarker;
    const claim = JSON.stringify(mine);
    let claimed: boolean;
    try {
      claimed = await store.setIfAbsent(slot, claim, s.cooldownSeconds);
    } catch (err) {
      // The write may have landed anyway. Nothing will record it, so nobody could resume it: take it back.
      await store.get(slot).then((v) => (v === claim ? store.del(slot) : undefined)).catch(() => {});
      throw err;
    }
    if (claimed) {
      deps.sink.opened({
        publicId: mine.tripId, organizationId: who.org, virtualKeyId: who.key, runId: who.run, rule: f.rule, scope: f.scope,
        mode: enforce ? 'enforce' : 'alert_only', reason, evidence: f.evidence, snapshot: await totals(store, k),
        expiresAt: new Date(Date.now() + s.cooldownSeconds * 1000),
      });
      return enforce
        ? { action: 'block', runId: who.run, ...mine }
        : { action: 'flag', runId: who.run, rule: f.rule };
    }
    if (!enforce) return { action: 'flag', runId: who.run, rule: f.rule };
    const held = (await marker(store, slot)) ?? mine;
    deps.sink.hit(who.org, held.tripId);
    return { action: 'block', runId: who.run, ...held };
  }

  const grants = async (store: RunStore, k: Keys, rule: Rule) => 1 + Number((await store.get(k.grant(rule))) ?? 0);

  async function checkUnsafe(i: CheckInput, runId: string, named: boolean): Promise<CheckResult> {
    const s = await settingsFor(i.auth.organizationId.toString());
    if (s.mode === 'off') return runOf(runId);
    return within(CHECK_DEADLINE_MS, 'check', applyRules(i, s, runId, named));
  }

  async function applyRules(i: CheckInput, s: Settings, runId: string, named: boolean): Promise<CheckResult> {
    const org = i.auth.organizationId.toString();
    const key = i.auth.virtualKeyId.toString();
    const store = deps.store();
    const k = keys(org, key, runId);
    const who = { org, key, run: runId };

    if (s.mode === 'enforce') {
      const held = (await marker(store, k.runMarker)) ?? (await marker(store, k.keyMarker));
      if (held) {
        deps.sink.hit(org, held.tripId);
        return { action: 'block', runId, ...held };
      }
    }

    const t = s.thresholds;
    const body = (i.body ?? {}) as { messages?: unknown };
    const conversation = Array.isArray(body.messages);
    const length = await store.add(k.length, 1, RUN_TTL);
    let warning: Rule | undefined;

    if (conversation) {
      const loop = detectToolLoop(body.messages);
      if (loop) {
        const acknowledged = Number((await store.get(k.ack(loop.signature))) ?? 0);
        if (t.tool_loop !== null && loop.count >= acknowledged + t.tool_loop) {
          return trip(store, k, who, s, {
            rule: 'tool_loop', scope: 'run', reason: loopReason(loop),
            evidence: { signature: loop.signature, count: loop.count, limit: acknowledged + t.tool_loop, tools: loop.toolNames },
          });
        }
        if (t.tool_loop_warn !== null && loop.count >= acknowledged + t.tool_loop_warn) warning = 'tool_loop';
      }
      const retry = Number(i.headers['x-stainless-retry-count'] ?? 0) > 0;
      if (t.repeat_request !== null && !retry) {
        const fingerprint = requestFingerprint(body);
        const seen = await store.windowAdd(k.repeat(fingerprint), 1, MINUTE);
        if (seen >= t.repeat_request) {
          return trip(store, k, who, s, {
            rule: 'repeat_request', scope: 'run', reason: `Tokenistt stopped this run: the identical request arrived ${seen} times within a minute.`,
            evidence: { fingerprint, count: seen, limit: t.repeat_request },
          });
        }
      }
    }

    if (t.velocity !== null) {
      const [mine, wholeKey] = [await store.windowAdd(k.requests, 1, MINUTE), await store.windowAdd(k.keyRequests, 1, MINUTE)];
      if (named && mine > t.velocity) {
        return trip(store, k, who, s, {
          rule: 'velocity', scope: 'run', reason: `Tokenistt stopped this run: ${mine} requests within a minute (limit ${t.velocity}).`,
          evidence: { value: mine, limit: t.velocity },
        });
      }
      const keyLimit = t.velocity * KEY_SCOPE_MULTIPLIER;
      if (wholeKey > keyLimit) {
        return trip(store, k, who, s, {
          rule: 'velocity', scope: 'key', reason: `Tokenistt stopped this API key: ${wholeKey} requests within a minute across its runs (limit ${keyLimit}).`,
          evidence: { value: wholeKey, limit: keyLimit },
        });
      }
    }

    if (named && conversation && t.run_length !== null) {
      const limit = t.run_length * (await grants(store, k, 'run_length'));
      if (length > limit) {
        return trip(store, k, who, s, {
          rule: 'run_length', scope: 'run', reason: `Tokenistt stopped this run: it passed ${limit} requests.`,
          evidence: { value: length, limit },
        });
      }
    }

    return warning ? { action: 'flag', runId, rule: warning } : runOf(runId);
  }

  async function observeUnsafe(o: Observation): Promise<void> {
    const s = await settingsFor(o.orgId);
    if (s.mode === 'off') return;
    const store = deps.store();
    const k = keys(o.orgId, o.keyId, o.runId);
    const who = { org: o.orgId, key: o.keyId, run: o.runId };
    const t = s.thresholds;
    const named = o.runId !== unnamedRun(o.keyId);

    if (!o.priced) await store.set(k.unpriced, '1', RUN_TTL);
    await store.add(k.tokens, o.freshTokens, RUN_TTL);
    const cost = await store.add(k.cost, o.costUsd, RUN_TTL);

    if (o.failed && !o.transient) {
      const errors = await store.add(k.errors, 1, RUN_TTL);
      if (named && t.error_storm !== null && errors >= t.error_storm) {
        await trip(store, k, who, s, {
          rule: 'error_storm', scope: 'run', reason: `Tokenistt stopped this run: ${errors} upstream calls in a row failed.`,
          evidence: { value: errors, limit: t.error_storm },
        });
      }
    } else if (!o.failed) {
      await store.del(k.errors);
    }

    if (t.token_burn !== null) {
      const mine = await store.windowAdd(k.burn, o.freshTokens, BURN_WINDOW);
      const wholeKey = await store.windowAdd(k.keyBurn, o.freshTokens, BURN_WINDOW);
      const keyLimit = t.token_burn * KEY_SCOPE_MULTIPLIER;
      const run = named && mine >= t.token_burn;
      if (run || wholeKey >= keyLimit) {
        const [value, limit] = run ? [mine, t.token_burn] : [wholeKey, keyLimit];
        await trip(store, k, who, s, {
          rule: 'token_burn', scope: run ? 'run' : 'key',
          reason: `Tokenistt stopped this ${run ? 'run' : 'API key'}: ${value.toLocaleString('en-US')} tokens within 5 minutes (limit ${limit.toLocaleString('en-US')}).`,
          evidence: { value, limit },
        });
      }
    }

    if (named && t.run_cost !== null) {
      const limit = t.run_cost * (await grants(store, k, 'run_cost'));
      if (cost >= limit) {
        await trip(store, k, who, s, {
          rule: 'run_cost', scope: 'run', reason: `Tokenistt stopped this run: it has cost $${cost.toFixed(2)} (limit $${limit.toFixed(2)}).`,
          evidence: { value: cost, limit },
        });
      }
    }
  }

  const complain = (what: string, err: unknown) => console.error(`[Breaker] ${what} failed, allowing:`, err instanceof Error ? err.message : err);

  return {
    async check(i) {
      let runId = unnamedRun(String(i.auth.virtualKeyId));
      try {
        const run = resolveRunId(i.headers, i.body, i.auth.virtualKeyId);
        runId = run.runId;
        return await checkUnsafe(i, runId, run.named);
      } catch (err) {
        complain('check', err);
        return runOf(runId);
      }
    },

    async observe(o) {
      try {
        await observeUnsafe(o);
      } catch (err) {
        complain('observe', err);
      }
    },

    async resume(t, orgId) {
      const store = deps.store();
      const k = keys(orgId, t.virtual_key_id, t.run_id);
      const evidence = (t.evidence ?? {}) as { signature?: string; count?: number; fingerprint?: string };
      // Without an allowance the next request would trip the same rule again.
      if (t.rule === 'tool_loop' && evidence.signature) await store.set(k.ack(evidence.signature), String(evidence.count ?? 0), RUN_TTL);
      if (t.rule === 'run_cost' || t.rule === 'run_length') await store.add(k.grant(t.rule), 1, RUN_TTL);
      const counters: Partial<Record<Rule, string[]>> = {
        repeat_request: evidence.fingerprint ? [k.repeat(evidence.fingerprint)] : [],
        velocity: t.scope === 'key' ? [k.keyRequests] : [k.requests],
        token_burn: t.scope === 'key' ? [k.keyBurn] : [k.burn],
        error_storm: [k.errors],
      };
      await store.del(t.scope === 'key' ? k.keyMarker : k.runMarker, k.flag(t.scope, t.rule), ...(counters[t.rule] ?? []));
    },

    async kill(t, orgId) {
      const k = keys(orgId, t.virtual_key_id, t.run_id);
      const dead: Marker = { tripId: t.id, rule: t.rule, reason: `This run was killed. ${NEXT_STEP}` };
      await deps.store().set(t.scope === 'key' ? k.keyMarker : k.runMarker, JSON.stringify(dead), KILL_SECONDS);
    },

    invalidateSettings(orgId) {
      cache.delete(orgId);
      loading.delete(orgId);
    },
  };
}
