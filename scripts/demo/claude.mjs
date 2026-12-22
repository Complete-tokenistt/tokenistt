#!/usr/bin/env node
/**
 * The breaker stopping a REAL Claude Code, with a FAKE model behind it:   npm run demo:claude
 * (needs `npm run demo` running, and `claude` on the PATH)
 *
 * Claude Code is the real client: it really runs the tool and really sends the results back. The "model" is
 * scripts/demo/fake-anthropic.mjs, which asks for the same harmless failing command every time, so no paid
 * key is needed and nothing is billed. Token counts and costs in this run are simulated.
 *
 * It runs in .demo/claude-work with its own Claude and Tokenistt config directories, so your login, settings
 * and CLI config are not touched. Only `node` commands are allowed to run.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const state = join(root, '.demo');
const envFile = join(state, 'env.json');
if (!existsSync(envFile)) {
  console.error('Start the demo stack first: npm run demo');
  process.exit(2);
}
const { gatewayUrl, dashboardUrl, apiKey } = JSON.parse(readFileSync(envFile, 'utf8'));
const work = join(state, 'claude-work');
const claudeConfig = join(state, 'claude-config');
const cliConfig = join(state, 'cli-config');
const cli = join(root, 'cli', 'bin', 'tokenistt.js');

rmSync(work, { recursive: true, force: true });
for (const d of [work, claudeConfig, cliConfig]) mkdirSync(d, { recursive: true });
writeFileSync(join(work, 'README.md'), '# Pricing demo\nA scratch project for the runaway breaker demo.\n');

const color = (code, s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s) => color('2', s), red = (s) => color('31;1', s), yellow = (s) => color('33;1', s);

// The user's own Claude and Anthropic variables must not leak into the demo client.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|TOKENISTT)/i.test(k)));
const cliEnv = { ...env, TOKENISTT_CONFIG_DIR: cliConfig, TOKENISTT_API_URL: gatewayUrl, TOKENISTT_API_KEY: apiKey };

/** Session recording is a bonus: if the CLI is not built, the demo still runs without the linked session. */
function tokenistt(...args) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: work, env: cliEnv, encoding: 'utf8' });
  if (r.status !== 0) console.log(dim(`(tokenistt ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim().split('\n')[0]})`));
  return r.status === 0;
}
const git = (...args) => spawnSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', ...args], { cwd: work });
git('init', '-q');
git('add', '.');
git('commit', '-qm', 'demo project');
const recording = tokenistt('init') && tokenistt('agents', 'connect', 'claude-code', '--yes');

console.log(`\n${yellow('Real Claude Code, SIMULATED model (fake upstream). Nothing is billed.')}`);
console.log(dim(`Watch ${dashboardUrl}/runs\n`));

const claude = spawn('claude', ['-p', 'Fix the failing pricing test.', '--allowedTools', 'Bash(node:*)', '--output-format', 'stream-json', '--verbose'], {
  cwd: work,
  env: { ...env, CLAUDE_CONFIG_DIR: claudeConfig, ANTHROPIC_BASE_URL: gatewayUrl, ANTHROPIC_API_KEY: apiKey },
  stdio: ['ignore', 'pipe', 'pipe'],
});
claude.on('error', (e) => {
  console.error(red(`Could not start Claude Code (${e.message}). Use npm run demo:agent instead.`));
  process.exit(1);
});

let turn = 0;
let stopped = false;
let carry = '';
claude.stdout.on('data', (chunk) => {
  const lines = (carry + chunk).split('\n');
  carry = lines.pop();
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    for (const c of e.message?.content ?? []) {
      if (c.type === 'tool_use') console.log(`claude  turn ${String(++turn).padStart(2)}  ${c.name}: run the failing test`);
      if (c.type === 'tool_result') console.log(dim(`        → ${String(c.content).replace(/\s+/g, ' ').slice(0, 90)}`));
    }
    if (e.type === 'result') {
      stopped = /Tokenistt stopped this run/.test(String(e.result));
      console.log(`\n${stopped ? red('■ STOPPED  Claude Code received:') : 'Claude Code finished:'}\n  ${e.result}\n`);
    }
  }
});
claude.stderr.on('data', (d) => process.stderr.write(dim(String(d))));
const timer = setTimeout(() => claude.kill(), 180_000);

claude.on('close', () => {
  clearTimeout(timer);
  if (recording && tokenistt('sync', '--enable')) console.log(dim('Session summary synced: open the trip on Agent runs to see the linked session.'));
  if (!stopped) console.error(red('The breaker did not stop the run. Is the mode "enforce"?'));
  process.exit(stopped ? 0 : 1);
});
