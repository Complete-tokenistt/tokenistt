/** Screens as lines of text. Pure functions of real data, so they can be tested without a terminal and never overflow. */
import { describeCost, sumCosts } from '../agents/sessions.js';
import type { DashboardData, FinopsData, FinopsRow, UsageGroup } from './data.js';
import { cellWidth, formatDuration, truncateCells, wrapCells } from './format.js';
import { CLI_HELP } from './commands.js';
import { NANO_WINDOW } from '../memory/nano.js';
import type { Glyphs, Tone } from './theme.js';

export interface Seg { t: string; tone?: Tone; bold?: boolean }
export interface Line { segs: Seg[]; selected?: boolean }
export interface View {
  lines: Line[];
  /** Line to keep in view. Absent: the screen scrolls freely. */
  focus?: number;
  /** How many things the cursor can select. */
  count: number;
  /** For clicking: which selectable item each line is, by line index. */
  itemAt?: Map<number, number>;
  /** Sub-tabs drawn on the first line, if any, so a click on them can be mapped. */
  tabs?: { names: readonly string[]; active: number };
}
export interface Opts { selected: number; glyphs: Glyphs; width: number; finopsTab?: number; detailKey?: string }

export const L = (t: string, tone?: Tone, bold?: boolean): Line => ({ segs: [{ t, ...(tone ? { tone } : {}), ...(bold ? { bold } : {}) }] });
export const blank = (): Line => L('');
const head = (t: string): Line => L(t, 'accent', true);
const kv = (k: string, v: string, tone?: Tone, w = 16): Line => ({ segs: [{ t: k.padEnd(w), tone: 'dim' }, { t: v, ...(tone ? { tone } : {}) }] });
const sum = (o: Record<string, number> | undefined): number => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
export const tokens = (n: number | null | undefined): string => (n === null || n === undefined ? 'unknown' : n.toLocaleString('en-US'));
export const usd = (n: number): string => `$${n.toFixed(n !== 0 && Math.abs(n) < 1 ? 4 : 2)}`;

export function agentTone(state: string): Tone { return state === 'active' ? 'ok' : state === 'idle' || state === 'connected' ? 'warn' : 'dim'; }

/** Status column of the home screen. */
export function homeSummary(d: DashboardData, g: Glyphs): Line[] {
  const active = d.sessions.filter((s) => s.state === 'active').length;
  return [
    head('Project'),
    kv('Repository', d.project.name),
    kv('Branch', d.project.branch ?? 'none'),
    kv('Commit', d.project.commit ? `${d.project.commit} ${d.project.subject ?? ''}`.trim() : 'none yet'),
    blank(), head('Agents'),
    ...d.agents.map((a): Line => ({ segs: [{ t: a.name.padEnd(20), tone: 'dim' }, { t: `${a.state === 'not connected' ? g.ring : g.bullet} ${a.state}`, tone: agentTone(a.state) }] })),
    blank(), head('Knowledge'),
    kv('Graph', d.graph ? `${sum(d.graph.nodes)} nodes, ${d.graph.files.total} files` : 'not indexed', d.graph ? undefined : 'warn'),
    kv('Memory', `${d.memory.active} active, ${d.memory.stale} stale`),
    kv('Sessions', `${d.sessions.length} recorded, ${active} active`),
    blank(), head('Gateway'),
    kv('State', `${d.gateway.state}${d.gateway.url ? ` (${d.gateway.url})` : ''}`, d.gateway.state === 'connected' ? 'ok' : d.gateway.state === 'unreachable' ? 'err' : 'dim'),
    kv('Sync', d.project.syncEnabled ? 'on' : 'off'),
  ];
}

export function agentsView(d: DashboardData, { selected, glyphs: g, width, detailKey }: Opts): View {
  if (detailKey !== undefined) {
    const s = d.sessions.find((session) => session.key === detailKey);
    if (!s) return { lines: [L('This session is no longer available.', 'warn')], count: 0 };
    return { lines: [
      head(`Session ${s.id}`), blank(),
      ...wrapCells(`Branch: ${s.branch ?? 'unknown'}`, width).map((t) => L(t)),
      ...wrapCells(`Models: ${s.models.join(', ') || 'unknown'}`, width).map((t) => L(t)),
      ...wrapCells(`Cost: ${describeCost(s.cost)}`, width).map((t) => L(t, s.cost.costUsd === null ? 'warn' : undefined)),
      ...wrapCells(`Changed: ${[...s.files.created, ...s.files.modified, ...s.files.deleted].slice(0, 6).join(', ') || 'nothing'}`, width).map((t) => L(t)),
      L(`Errors: ${s.counts.errors}`, s.counts.errors ? 'warn' : undefined),
      ...wrapCells(`Tests: ${s.counts.testsPassed} passed, ${s.counts.testsFailed} failed${s.counts.testsUnknown ? `, ${s.counts.testsUnknown} unknown` : ''}`, width).map((t) => L(t, s.counts.testsFailed ? 'err' : undefined)),
    ], count: 0 };
  }
  const lines: Line[] = [head('Agents')];
  for (const a of d.agents) {
    lines.push({ segs: [{ t: `${a.state === 'not connected' ? g.ring : g.bullet} `, tone: agentTone(a.state) }, { t: a.name.padEnd(14) }, { t: a.state.padEnd(14), tone: agentTone(a.state) }, { t: `${a.installed ? 'installed' : 'not found'}, ${a.verification === 'live' ? 'checked against the real agent' : 'from docs only'}`, tone: 'dim' }] });
    if (!a.connected) lines.push(L(`    connect with: tokenistt agents connect ${a.id}`, 'dim'));
  }
  lines.push(blank(), head('Sessions'));
  if (!d.sessions.length) { lines.push(L('No sessions recorded yet. Connect an agent with tokenistt agents connect.', 'dim')); return { lines, count: 0 }; }
  const at = Math.min(selected, d.sessions.length - 1);
  let focus = 0;
  const itemAt = new Map<number, number>();
  d.sessions.forEach((x, i) => {
    itemAt.set(lines.length, i);
    if (i === at) focus = lines.length;
    lines.push({ selected: i === at, segs: [{ t: `${i === at ? g.prompt : ' '} ${x.id.slice(0, 8)}  ${x.agent.padEnd(12)} `, tone: i === at ? 'accent' : 'dim' }, { t: x.state.padEnd(9), tone: agentTone(x.state) }, { t: ` ${formatDuration(x.durationMs).padStart(8)}  tokens ${tokens(x.tokens?.total ?? null)}` }] });
  });
  return { lines, focus, count: d.sessions.length, itemAt };
}

export function memoryView(d: DashboardData, { selected, glyphs: g, width, detailKey }: Opts): View {
  if (detailKey !== undefined) {
    const m = d.memories.find((entry) => entry.id === detailKey);
    if (!m) return { lines: [L('This memory entry is no longer available.', 'warn')], count: 0 };
    return { lines: [
      head('Memory entry'), L(`Status: ${m.status}`, m.status === 'stale' ? 'warn' : 'dim'), blank(),
      ...m.content.split(/\r?\n/).flatMap((line) => wrapCells(line, width).map((t) => L(t))),
    ], count: 0 };
  }
  const lines: Line[] = [head('Memory'), kv('Entries', `${d.memory.active} active, ${d.memory.stale} stale`), kv('Updated', d.memory.lastUpdated ?? 'never'), blank()];
  if (!d.memories.length) { lines.push(L('Nothing remembered yet. Run tokenistt memory update.', 'dim')); return { lines, count: 0 }; }
  const at = Math.min(selected, d.memories.length - 1);
  let focus = 0;
  const itemAt = new Map<number, number>();
  d.memories.forEach((m, i) => {
    itemAt.set(lines.length, i);
    if (i === at) focus = lines.length;
    lines.push({ selected: i === at, segs: [{ t: `${i === at ? g.prompt : ' '} ${m.status === 'stale' ? '?' : ' '} `, tone: m.status === 'stale' ? 'warn' : 'accent' }, { t: m.content.replace(/\s+/g, ' ') }] });
  });
  return { lines, focus, count: d.memories.length, itemAt };
}

export function graphView(d: DashboardData): View {
  if (!d.graph) return { lines: [head('Knowledge graph'), L('Not indexed yet. Run tokenistt map.', 'dim')], count: 0 };
  const lines: Line[] = [head('Knowledge graph'), kv('Files', String(d.graph.files.total)), kv('Nodes', String(sum(d.graph.nodes))), kv('Relationships', String(sum(d.graph.edges))), kv('Updated', d.graph.generatedAt),
    kv('Languages', Object.entries(d.graph.languages).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'), blank(), head('Node types'),
    ...Object.entries(d.graph.nodes).map(([k, v]) => kv(k, String(v))), blank(), head('Largest areas'),
    ...d.largest.map((a) => kv(String(a.nodes), a.name)), blank(), head('Most depended on'),
    ...d.mostUsed.map((a) => kv(String(a.dependents), `${a.name}${a.path ? `  ${a.path}` : ''}`)), blank(), L('Explore all of it with tokenistt graph --open.', 'dim')];
  return { lines, count: lines.length };
}

export function nanoView(d: DashboardData): View {
  const nano = d.nano;
  const lines = [head('Nano')];
  if (!nano) return { lines: [...lines, L('Nano startup is disabled for this session.', 'dim')], count: 0 };
  const stateLabels = { loaded: 'Loaded in Ollama', installed: 'Installed, idle', missing: 'Model missing', unavailable: 'Ollama unavailable' };
  lines.push(
    kv('Model', nano.model),
    kv('Runtime', stateLabels[nano.runtime.state], nano.runtime.state === 'loaded' ? 'ok' : 'warn'),
    kv('Context window', nano.runtime.context ? `${tokens(nano.runtime.context)} tokens` : `${tokens(NANO_WINDOW)} tokens configured`),
    kv('Last synced agents', nano.configured.map((agent) => agent === 'codex' ? 'Codex' : agent === 'claude-code' ? 'Claude Code' : agent).join(', ') || 'none configured'),
    blank(),
    head('Project context'),
    kv('Snapshots', '.tokenistt/nano/'),
    kv('Cache entries', String(nano.cache.entries)),
    kv('Last cached', nano.cache.updatedAt ?? 'no active entries'),
    blank(),
    L('tokenistt nano install · download and load', 'dim'),
    L('tokenistt nano sync · refresh context and connect agents', 'dim'),
    L('tokenistt nano "<task>" · retrieve context', 'dim'),
    ...nano.issues.map((issue) => L(issue, 'warn')),
  );
  return { lines, count: 0 };
}

function spark(values: number[], bars: string): string {
  const max = Math.max(...values, 0);
  if (!max) return bars[0]!.repeat(values.length);
  return values.map((v) => bars[Math.min(bars.length - 1, Math.floor((v / max) * (bars.length - 1)))]).join('');
}

function bar(share: number, w: number, g: Glyphs): string {
  const n = Math.max(0, Math.min(w, Math.round(share * w)));
  return (g.border === 'round' ? '█' : '#').repeat(n) + ' '.repeat(w - n);
}

export const FINOPS_TABS = ['Overview', 'Models', 'Daily', 'Weekly', 'Sessions'] as const;

const n0 = (n: number): string => Math.round(n).toLocaleString('en-US');

interface Col { head: string; width: number; right?: boolean }
const metric = (head: string, width = 12): Col => ({ head, width, right: true });
const metricsWidth = (cols: Col[]): number => cols.reduce((w, col) => w + col.width + 2, 0);
const tableColumns = (label: string, width: number, metrics: Col[]): Col[] =>
  [{ head: label, width: width - metricsWidth(metrics) }, ...metrics];

function tableLines(cols: Col[], rows: Array<{ cells: string[]; tone?: Tone }>, foot?: string[]): Line[] {
  const cell = (c: Col, t: string, last: boolean): string => {
    const cut = truncateCells(t, c.width);
    const pad = ' '.repeat(c.width - cellWidth(cut));
    return c.right ? pad + cut : last ? cut : cut + pad;
  };
  const row = (cells: string[], tone?: Tone, bold?: boolean): Line => ({ segs: [{ t: cols.map((c, i) => cell(c, cells[i] ?? '', i === cols.length - 1)).join('  '), ...(tone ? { tone } : {}), ...(bold ? { bold } : {}) }] });
  const out: Line[] = [row(cols.map((c) => c.head), 'dim')];
  for (const r of rows) out.push(row(r.cells, r.tone));
  if (foot) out.push(row(foot, undefined, true));
  return out;
}

function ledgerTable(title: string, keyHead: string, rows: FinopsRow[], width: number, limit = 40): Line[] {
  const out: Line[] = [head(title)];
  if (!rows.length) return [...out, L('No requests in this period.', 'dim')];
  const shown = rows.slice(0, limit);
  const unpriced = rows.some((r) => r.zeroCost > 0);
  const requests = metric('requests', 8);
  const cost = metric('cost', 13);
  const wide = [requests, metric('input'), metric('output'), metric('cached'), ...(unpriced ? [metric('unpriced', 8)] : []), cost];
  const breakdown = width >= 18 + metricsWidth(wide);
  const showTokens = width >= 12 + metricsWidth([requests, metric('tokens'), cost]);
  const cols = tableColumns(keyHead, width, breakdown ? wide : [requests, ...(showTokens ? [metric('tokens')] : []), cost]);
  const cells = (r: FinopsRow, key: string): string[] => [
    key, n0(r.requests),
    ...(breakdown ? [n0(r.input), n0(r.output), n0(r.cached), ...(unpriced ? [r.zeroCost ? n0(r.zeroCost) : ''] : [])] : showTokens ? [n0(r.tokens)] : []),
    usd(r.costUsd),
  ];
  const sum = (f: (r: FinopsRow) => number): number => rows.reduce((t, r) => t + f(r), 0);
  const zeroCost = sum((r) => r.zeroCost);
  const foot = cells({ key: '', requests: sum((r) => r.requests), input: sum((r) => r.input), output: sum((r) => r.output), cached: sum((r) => r.cached), tokens: sum((r) => r.tokens), costUsd: sum((r) => r.costUsd), errors: 0, zeroCost, p95Ms: null }, 'total');
  out.push(...tableLines(cols, shown.map((r) => ({ cells: cells(r, r.key), ...(r.zeroCost ? { tone: 'warn' as Tone } : {}) })), foot));
  if (rows.length > limit) out.push(L(`Showing ${limit} of ${rows.length}.`, 'dim'));
  if (unpriced) out.push(...wrapCells(`${n0(zeroCost)} requests had tokens without a catalog price and contributed $0.00 to these totals.`, width).map((t) => L(t, 'warn')));
  return out;
}

function agentTable(title: string, keyHead: string, rows: UsageGroup[], width: number, limit = 40): Line[] {
  const out: Line[] = [head(title)];
  if (!rows.length) return [...out, L('No agent usage recorded here yet.', 'dim')];
  const requests = metric('requests', 8);
  const cost = metric('est. cost', 17);
  const wide = [requests, metric('input'), metric('output'), metric('cache read'), metric('cache write'), cost];
  const breakdown = width >= 18 + metricsWidth(wide);
  const showTokens = width >= 12 + metricsWidth([requests, metric('tokens'), cost]);
  const cols = tableColumns(keyHead, width, breakdown ? wide : [requests, ...(showTokens ? [metric('tokens')] : []), cost]);
  const estimated = (c: UsageGroup['cost']): string => {
    if (c.costUsd !== null) return `~${usd(c.costUsd)}`;
    const known = c.knownUsd ?? 0;
    return known > 0 ? `~${usd(known)} + ?` : 'unknown';
  };
  const cells = (r: Pick<UsageGroup, 'requests' | 'input' | 'output' | 'cacheRead' | 'cacheCreation' | 'total' | 'cost'>, key: string): string[] => [
    key, n0(r.requests),
    ...(breakdown ? [n0(r.input), n0(r.output), n0(r.cacheRead), n0(r.cacheCreation)] : showTokens ? [n0(r.total)] : []),
    estimated(r.cost),
  ];
  const total = rows.reduce((t, r) => ({
    requests: t.requests + r.requests, input: t.input + r.input, output: t.output + r.output,
    cacheRead: t.cacheRead + r.cacheRead, cacheCreation: t.cacheCreation + r.cacheCreation, total: t.total + r.total,
  }), { requests: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 });
  const costTotal = sumCosts(rows.map((r) => r.cost));
  const foot = cells({ ...total, cost: costTotal }, 'total');
  out.push(...tableLines(cols, rows.slice(0, limit).map((r) => ({ cells: cells(r, r.label), ...(r.cost.costUsd === null ? { tone: 'warn' as Tone } : {}) })), foot));
  if (costTotal.costUsd === null && (costTotal.knownUsd ?? 0) > 0) out.push(L('+ ? marks an incomplete estimate.', 'warn'));
  if (rows.length > limit) out.push(L(`Showing ${limit} of ${rows.length}.`, 'dim'));
  return out;
}

const LEDGER = 'From your gateway (the ledger)';
const AGENTS = 'Coding agents on this machine (estimates: tokens x catalog prices, not your bill)';

export function finopsView(d: DashboardData, { glyphs: g, width, finopsTab = 0 }: Opts): View {
  const tab = Math.max(0, Math.min(FINOPS_TABS.length - 1, finopsTab));
  const f: FinopsData | undefined = d.finops;
  const lines: Line[] = [{ segs: FINOPS_TABS.flatMap((t, i) => [{ t: i ? '  ' : '' }, { t, tone: (i === tab ? 'accent' : 'dim') as Tone, bold: i === tab }]) }, L('[ and ] switch tabs, or click one', 'dim'), blank()];
  const ledgerNote = (): Line[] | null => {
    if (d.gateway.state !== 'connected') return [L(d.gateway.state === 'not configured' ? 'No gateway configured. Run tokenistt login.' : `Gateway ${d.gateway.url ?? ''} is unreachable.`, 'dim')];
    if (!f) return [L('Loading from the gateway...', 'dim')];
    if (f.state !== 'ok') return [L(f.state === 'no credentials' ? 'No management credentials.' : 'Could not read the ledger.', 'warn'), L(f.detail ?? '', 'dim')];
    return null;
  };
  const note = ledgerNote();
  const ledger = (title: string, keyHead: string, pick: (x: FinopsData) => FinopsRow[], newestFirst: boolean, limit?: number): Line[] =>
    note ? [head(title), ...note] : ledgerTable(title, keyHead, newestFirst ? pick(f as FinopsData).slice().reverse() : pick(f as FinopsData), width, limit);

  if (tab === 0) {
    lines.push(head('Gateway spend'));
    if (note) lines.push(...note);
    else if (f) {
      const t = f.total;
      lines.push(t ? kv(`Last ${f.days} days`, `${usd(t.costUsd)}  ${t.requests.toLocaleString('en-US')} requests  ${tokens(t.tokens)} tokens`) : L('No requests in this period.', 'dim'));
      if (t?.errors) lines.push(kv('Errors', String(t.errors), 'warn'));
      if (t?.zeroCost) lines.push(kv('Unpriced', `${t.zeroCost} requests had tokens but no catalog price ($0.00 means unknown)`, 'warn'));
      if (f.byDay.length) lines.push(kv('Per day', spark(f.byDay.slice(-30).map((r) => r.costUsd), g.bars)), L(`  ${f.byDay[Math.max(0, f.byDay.length - 30)]?.key.slice(0, 10)} to ${f.byDay[f.byDay.length - 1]?.key.slice(0, 10)}`, 'dim'));
      lines.push(blank(), head('Budgets'));
      if (!f.budgets.length) lines.push(L('No budgets set.', 'dim'));
      for (const b of f.budgets) lines.push({ segs: [{ t: `${b.name ?? b.scope}`.slice(0, 24).padEnd(25) }, { t: `${usd(b.capUsd)} ${b.period}`.padEnd(18), tone: 'accent' }, { t: `${b.mode}${b.active ? '' : ' (off)'}`, tone: 'dim' }] });
    }
    lines.push(blank(), head('Coding agents (estimates)'));
    for (const c of d.costs) lines.push(kv(c.agent, c.sessions ? `${c.sessions} sessions, ${c.tokens.toLocaleString('en-US')} tokens${c.unreportedSessions ? ` (+${c.unreportedSessions} unreported)` : ''}, ${describeCost(c.cost)}` : 'none', c.sessions ? undefined : 'dim'));
    const fix = d.costs.flatMap((c) => c.cost.unpricedModels ?? []);
    if (fix.length) lines.push(L(`No price for: ${[...new Set(fix)].slice(0, 6).join(', ')}. Run tokenistt models --refresh, or add them to .tokenistt/prices.json`, 'warn'));
    lines.push(L('Estimates are tokens times catalog prices, not your bill. On a subscription they are not spend at all.', 'dim'));
  } else if (tab === 1) {
    lines.push(...ledger(`${LEDGER}, last ${f?.days ?? 30} days, by model`, 'model', (x) => x.byModel, false), blank(),
      ...agentTable(`${AGENTS}, by model`, 'model', d.usage.model, width));
  } else if (tab === 2) {
    lines.push(...ledger(`${LEDGER}, by day (UTC), newest first`, 'day', (x) => x.byDay, true, 45), blank(),
      ...agentTable(`${AGENTS}, by day (UTC)`, 'day', d.usage.day, width, 45));
  } else if (tab === 3) {
    lines.push(...ledger(`${LEDGER}, by week (Monday start, UTC), newest first`, 'week of', (x) => x.byWeek, true, 20), blank(),
      ...agentTable(`${AGENTS}, by week (Monday start, UTC)`, 'week of', d.usage.week, width, 20));
  } else {
    lines.push(...agentTable(`${AGENTS}, by session, largest first`, 'session', d.usage.session, width), blank());
    lines.push(head('Agent sessions synced to your gateway (all machines, estimates)'));
    if (note) lines.push(...note);
    else if (f && f.sessions.length === 0) lines.push(L('None synced. Turn it on with tokenistt sync --enable.', 'dim'));
    else if (f) {
      const metrics = [metric('tokens'), metric('cost', 13), { head: 'started', width: 16 }];
      const showRepo = width >= 12 + metricsWidth([...metrics, { head: 'repository / models', width: 27 }]);
      const showStarted = width >= 12 + metricsWidth(metrics);
      const cols = tableColumns('agent', width, showRepo ? [...metrics, { head: 'repository / models', width: 27 }] : showStarted ? metrics : metrics.slice(0, 2));
      lines.push(...tableLines(cols, f.sessions.slice(0, 40).map((x) => ({ cells: [
        x.agent, x.tokens === null ? 'unknown' : n0(x.tokens), x.costUsd === null ? 'unknown' : usd(x.costUsd),
        x.startedAt.slice(0, 16).replace('T', ' '), `${x.repository ?? ''} ${x.models.join(', ')}`.trim(),
      ] }))));
    }
  }
  return { lines, count: lines.length, tabs: { names: FINOPS_TABS, active: tab } };
}

export function helpView(): View {
  const keys: Array<[string, string]> = [
    ['Enter', 'run what you typed, or open a selected session or memory'], ['Tab / Shift+Tab', 'next / previous screen (completes a /command)'], ['Ctrl+K', 'command palette'],
    ['Up / Down / PgUp / PgDn', 'select or scroll (the mouse wheel too)'], ['Home / End', 'oldest / newest'], ['[ and ]', 'FinOps tabs'], ['Esc', 'clear the prompt, stop a command, or close details'], ['Ctrl+L', 'clear the activity feed'], ['Ctrl+C', 'quit'],
  ];
  return {
    count: 0,
    lines: [
      head('How to use this'), L('Type a command, or a question about your code. Commands run right here and print into Activity.'),
      L('Example:  graph --open     map     impact src/app.ts     how does login work', 'dim'),
      L('Click the prompt or a tab with the mouse. Hold Shift to select and copy text.', 'dim'), blank(),
      head('Keys'), ...keys.map(([k, v]) => kv(k, v, undefined, 26)), blank(),
      head('Screens (type the name, or /name)'), L('home  agents  memory  graph  nano  finops'), blank(),
      head('Commands'), ...CLI_HELP.map(([n, d]) => kv(n, d, undefined, 26)), blank(),
      L('Add --help to any command for its options, e.g.  graph --help', 'dim'),
    ],
  };
}
