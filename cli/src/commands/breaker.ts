/** The gateway's runaway-run breaker: see which agent runs were stopped, and resume or kill them. */
import type { Command } from 'commander';
import { CliError, UsageError } from '../core/errors.js';
import { confirm } from '../core/prompt.js';
import type { Context } from '../context.js';

type GetCtx = (cmd: Command) => Context;

export interface Trip {
  id: string;
  run_id: string;
  rule: string;
  scope: string;
  status: string;
  reason: string;
  snapshot: { requests: number; tokens: number; costUsd: number; costComplete: boolean };
  hit_count: number;
  tripped_at: string;
  decided_by: string | null;
}
interface BreakerSettings {
  mode: string;
  cooldownSeconds: number;
  thresholds: Record<string, number | null>;
}

const P = '/v1/admin/breaker';
const MODES = ['off', 'alert_only', 'enforce'];
const STATUSES = ['flagged', 'open', 'resumed', 'killed', 'expired'];
const POLL_MS = 2000;

/** Server text goes to a terminal: drop control characters so it cannot move the cursor or clear the screen. */
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
const why = (t: Trip) => clean(t.reason.replace(/ Resume or kill it on the Agent runs page\.$/, ''));

function describeTrip(t: Trip): string[] {
  const title = t.status === 'open' ? '■ STOPPED' : t.status === 'flagged' ? '! FLAGGED' : `· ${t.status.toUpperCase()}`;
  const next = t.status === 'open' ? [`  tokenistt breaker resume ${clean(t.id)}   or   tokenistt breaker kill ${clean(t.id)}`] : [];
  return [`${title}  ${clean(t.run_id)}  (${clean(t.rule)})`, `  ${why(t)}`, ...next, ''];
}

/** Polls for trips and prints each one once, and again when it stops waiting for a decision. */
export async function watchTrips(
  list: () => Promise<Trip[]>,
  print: (line: string) => void,
  warn: (message: string) => void,
  opts: { polls?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const seen = new Map<string, string>();
  let down = false;
  for (let n = 0; n < (opts.polls ?? Infinity); n++) {
    try {
      const trips = await list();
      down = false;
      for (const t of [...trips].reverse()) {
        const before = seen.get(t.id);
        if (before === t.status) continue;
        // on the first look, only what still needs attention
        if (n > 0 || t.status === 'open') for (const line of describeTrip(t)) print(line);
        seen.set(t.id, t.status);
      }
    } catch (err) {
      if (!down) warn(`Cannot reach the gateway: ${err instanceof Error ? clean(err.message) : String(err)}. Still watching.`);
      down = true;
    }
    if (n + 1 < (opts.polls ?? Infinity)) await sleep(POLL_MS);
  }
}

async function sure(question: string, yes: boolean | undefined): Promise<void> {
  if (!yes && !(await confirm(question))) throw new CliError('Cancelled. Nothing was changed.', 1);
}

export function registerBreaker(program: Command, getCtx: GetCtx): void {
  const breaker = program.command('breaker').description('Agent runs the gateway stopped because they looped or ran away');

  const list = async (ctx: Context, status?: string) =>
    ctx.makeClient().get<Trip[]>('management', `${P}/trips`, { query: { status } });

  breaker.command('status').description('Breaker mode and how many runs are waiting').action(async (_o: unknown, cmd: Command) => {
    const ctx = getCtx(cmd);
    const settings = await ctx.makeClient().get<BreakerSettings>('management', `${P}/settings`);
    const trips = await list(ctx);
    const count = (s: string) => trips.filter((t) => t.status === s).length;
    ctx.out.result({ ...settings, stopped: count('open'), flagged: count('flagged') }, () => {
      ctx.out.line(`${ctx.out.bold('Runaway breaker')}  mode: ${clean(settings.mode)}`);
      ctx.out.line(`${count('open')} stopped and waiting · ${count('flagged')} flagged`);
    });
  });

  breaker.command('list').description('Recent trips')
    .option('--status <status>', STATUSES.join(', '))
    .action(async (o: { status?: string }, cmd: Command) => {
      const ctx = getCtx(cmd);
      if (o.status && !STATUSES.includes(o.status)) throw new UsageError(`Unknown status "${o.status}".`, `Use one of: ${STATUSES.join(', ')}.`);
      const trips = await list(ctx, o.status);
      ctx.out.result(trips, () => {
        ctx.out.table(trips.map((t) => ({ id: clean(t.id), run: clean(t.run_id), rule: clean(t.rule), status: clean(t.status), requests: t.snapshot.requests, tokens: t.snapshot.tokens })), [
          { key: 'id' }, { key: 'run' }, { key: 'rule' }, { key: 'status' }, { key: 'requests', align: 'right' }, { key: 'tokens', align: 'right' },
        ]);
      });
    });

  breaker.command('resume <id>').description('Let a stopped run continue').action(async (id: string, _o: unknown, cmd: Command) => {
    const ctx = getCtx(cmd);
    const t = await ctx.makeClient().post<Trip>('management', `${P}/trips/${encodeURIComponent(id)}/resume`);
    ctx.out.result(t, () => ctx.out.success(`Resumed ${clean(t.run_id)}.`));
  });

  breaker.command('kill <id>').description('Keep a stopped run blocked for 24 hours')
    .option('--yes', 'do not ask')
    .action(async (id: string, o: { yes?: boolean }, cmd: Command) => {
      const ctx = getCtx(cmd);
      await sure('Kill this run? It stays blocked for 24 hours.', o.yes);
      const t = await ctx.makeClient().post<Trip>('management', `${P}/trips/${encodeURIComponent(id)}/kill`);
      ctx.out.result(t, () => ctx.out.success(`Killed ${clean(t.run_id)}.`));
    });

  breaker.command('mode <mode>').description(`Change the breaker mode: ${MODES.join(', ')}`)
    .option('--yes', 'do not ask')
    .action(async (mode: string, o: { yes?: boolean }, cmd: Command) => {
      const ctx = getCtx(cmd);
      if (!MODES.includes(mode)) throw new UsageError(`Unknown mode "${mode}".`, `Use one of: ${MODES.join(', ')}.`);
      await sure(`Change the breaker mode to ${mode}?`, o.yes);
      const s = await ctx.makeClient().request<BreakerSettings>('management', 'PATCH', `${P}/settings`, { body: { mode } });
      ctx.out.result(s, () => ctx.out.success(`Breaker mode is ${clean(s.mode)}.`));
    });

  breaker.command('watch').description('Live view of runs as they are stopped. Ctrl+C to quit').action(async (_o: unknown, cmd: Command) => {
    const ctx = getCtx(cmd);
    const client = ctx.makeClient();
    // fail now, with a hint, on bad credentials or an older gateway
    const { mode } = await client.get<BreakerSettings>('management', `${P}/settings`);
    ctx.out.line(`${ctx.out.bold('Watching agent runs')}  ${ctx.out.dim(`mode: ${clean(mode)} · ${client.baseUrl} · Ctrl+C to quit`)}`);
    ctx.out.line();
    await watchTrips(() => client.get<Trip[]>('management', `${P}/trips`), (l) => ctx.out.line(l), (w) => ctx.out.warn(w));
  });
}
