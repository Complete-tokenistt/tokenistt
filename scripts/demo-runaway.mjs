#!/usr/bin/env node
/**
 * Runaway breaker demo: two SIMULATED agents share one API key. One gets stuck running the same failing
 * test; the other makes normal progress. The gateway stops only the stuck one.
 *
 *   npm run demo          # terminal 1: starts the whole demo stack
 *   npm run demo:agent    # terminal 2: this script
 *
 * Against your own gateway: set GATEWAY_URL and TOKENISTT_API_KEY, start `node scripts/demo-runaway.mjs --fake`
 * and give the gateway ANTHROPIC_BASE_URL=http://127.0.0.1:4600 ANTHROPIC_API_KEY=fake-demo-key.
 *
 * Flags: --once (exit after the first stop; 0 = stopped as expected), --fake (also run the fake upstream).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeAnthropic, MODEL } from './demo/fake-anthropic.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const saved = existsSync(join(root, '.demo', 'env.json')) ? JSON.parse(readFileSync(join(root, '.demo', 'env.json'), 'utf8')) : {};
const GATEWAY = (process.env.GATEWAY_URL || saved.gatewayUrl || 'http://localhost:3000').replace(/\/+$/, '');
const KEY = process.env.TOKENISTT_API_KEY || saved.apiKey;
const FAKE_PORT = Number(process.env.FAKE_PORT || 4600);
const once = process.argv.includes('--once');

if (!KEY) {
  console.error('No API key. Run `npm run demo` first, or set TOKENISTT_API_KEY.');
  process.exit(2);
}
if (process.argv.includes('--fake')) await startFakeAnthropic(FAKE_PORT);

const color = (code, s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = (s) => color('31;1', s), green = (s) => color('32', s), yellow = (s) => color('33;1', s), dim = (s) => color('2', s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stamp = Date.now().toString(36);
const agent = (name, task, result) => ({
  name, run: `demo-${name}-${stamp}`, result, turn: 0,
  system: `SIM ${name} (simulated agent for the Tokenistt demo)`,
  messages: [{ role: 'user', content: task }],
});
const stuck = agent('stuck', 'Fix the failing pricing test.', () => 'FAIL pricing.test: expected 0.0105, got 0.0110');
const healthy = agent('healthy', 'Review the modules one by one.', (input) => `contents of ${input.file_path}: export const ok = true;`);

/** One model call, then play the tool the "model" asked for. A refused call leaves the history unchanged. */
async function step(a) {
  const res = await fetch(`${GATEWAY}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': KEY, 'x-tokenistt-run': a.run },
    body: JSON.stringify({ model: MODEL, max_tokens: 256, system: a.system, messages: a.messages }),
  });
  const body = await res.json().catch(() => null);
  if (res.status === 403 && body?.error?.code === 'circuit_open') return { blocked: body.error.message };
  const call = body?.content?.find((c) => c.type === 'tool_use');
  if (!res.ok || !call) {
    throw new Error(`Unexpected reply ${res.status}: ${JSON.stringify(body)?.slice(0, 300)}\n` +
      `The gateway must run with ANTHROPIC_BASE_URL=http://127.0.0.1:${FAKE_PORT} ANTHROPIC_API_KEY=fake-demo-key`);
  }
  a.turn++;
  a.messages.push({ role: 'assistant', content: body.content });
  a.messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: a.result(call.input) }] });
  return { call };
}

const describe = (call) => `${call.name} ${call.input.command ?? call.input.file_path}`;

async function main() {
  console.log(`\n${yellow('SIMULATED agents, fake upstream. No real model is called.')}`);
  console.log(dim(`gateway ${GATEWAY} · runs ${stuck.run} and ${healthy.run}\n`));
  let blockedSince = 0;
  let killed = false;
  let healthyAfterKill = 0;

  for (;;) {
    const h = await step(healthy);
    if (h.blocked) throw new Error(`The healthy run was stopped, which should not happen: ${h.blocked}`);
    console.log(`${green('healthy')}  turn ${String(healthy.turn).padStart(2)}  ${describe(h.call)}`);

    if (!killed) {
      const s = await step(stuck);
      if (s.blocked) {
        if (!blockedSince) {
          blockedSince = Date.now();
          console.log(`\n${red('■ STOPPED')}  ${stuck.run}\n  ${s.blocked}\n  ${dim('Open Agent runs on the dashboard, then Resume or Kill. The healthy run keeps going.')}\n`);
          if (once) return;
        }
        if (s.blocked.startsWith('This run was killed.')) {
          killed = true;
          console.log(`\n${red('✖ KILLED')}  the stuck run stays blocked. The healthy run continues.\n`);
        } else if (Date.now() - blockedSince > 5 * 60_000) {
          killed = true;
          console.log(dim('Still stopped after 5 minutes; giving up on the stuck run.'));
        } else {
          console.log(`${red('stuck  ')}  waiting for a decision…`);
        }
      } else {
        if (blockedSince) console.log(`\n${green('▶ RESUMED')}  the stuck run continues\n`);
        blockedSince = 0;
        console.log(`${yellow('stuck  ')}  turn ${String(stuck.turn).padStart(2)}  ${describe(s.call)}  → same failure`);
        if (once && stuck.turn >= 20) throw new Error('Not stopped after 20 turns. Is the breaker mode "enforce"?');
      }
    } else if (++healthyAfterKill >= 5) {
      console.log('\nDone.');
      return;
    }
    await sleep(once ? 200 : blockedSince ? 3000 : 1500);
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(red(err.message));
  process.exit(1);
});
