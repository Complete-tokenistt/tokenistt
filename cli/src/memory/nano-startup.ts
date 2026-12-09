import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applyPlan, hookCommand, planConnect } from '../agents/connect.js';
import { adapterFor } from '../agents/registry.js';
import type { Context } from '../context.js';
import { buildContext, toMarkdown } from '../context/engine.js';
import { openDatabase } from '../store/db.js';
import type { Project } from '../store/project.js';
import { extractMemories } from './extract.js';
import { NANO_KEEP_ALIVE, NANO_MIN_CONTEXT, nanoProfile, nanoStandards } from './nano.js';

const BIN = fileURLToPath(new URL('../../bin/tokenistt.js', import.meta.url));
const URL_BASE = 'http://127.0.0.1:11434';
const NAME = 'tokenistt-nano';
const runFile = promisify(execFile);
const CODEX_START = '# BEGIN TOKENISTT NANO MCP';
const CODEX_END = '# END TOKENISTT NANO MCP';
const read = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : '';

function save(file: string, content: string): void {
  if (read(file) === content && existsSync(file)) return;
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, file);
}

async function configureClaude(root: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const options = { cwd: root, env, windowsHide: true, timeout: 12_000 };
  try {
    const { stdout } = await runFile('claude', ['mcp', 'get', NAME], options);
    if (!stdout.includes(`Command: ${process.execPath}`) || !stdout.includes(`Args: ${args.join(' ')}`)) {
      throw new Error(`Claude Code already defines ${NAME} with different settings`);
    }
    if (stdout.includes('Scope: Local config')) return;
  } catch (error) {
    const message = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    if (!message.includes(`No MCP server named "${NAME}"`)) throw error;
  }
  await runFile('claude', ['mcp', 'add', '--scope', 'local', NAME, '--', process.execPath, ...args], options);
}

function configureCodex(root: string, args: string[], backups: string): void {
  const file = join(root, '.codex', 'config.toml');
  const current = read(file);
  const block = [CODEX_START, '[mcp_servers.tokenistt-nano]', `command = ${JSON.stringify(process.execPath)}`,
    `args = ${JSON.stringify(args)}`, `cwd = ${JSON.stringify(root)}`, 'tool_timeout_sec = 75', CODEX_END].join('\n');
  const start = current.indexOf(CODEX_START);
  const end = current.indexOf(CODEX_END);
  if ((start !== -1 || end !== -1) && (start === -1 || end < start)) throw new Error(`${file} has a damaged Tokenistt MCP block`);
  const outside = start === -1 ? current : current.slice(0, start) + current.slice(end + CODEX_END.length);
  if (/^\s*["']?mcp_servers["']?\s*(?:=|\.\s*["']?tokenistt-nano)|^\s*\[\s*["']?mcp_servers["']?\s*\.\s*["']?tokenistt-nano["']?\s*(?:\]|\.)/m.test(outside)) {
    throw new Error(`${file} already defines ${NAME} with different settings`);
  }
  const after = start === -1
    ? `${current.trimEnd()}${current.trim() ? '\n\n' : ''}${block}\n`
    : current.slice(0, start) + block + current.slice(end + CODEX_END.length);
  if (after !== current) applyPlan({ file }, after, new Date(), backups);
}

async function ollama(path: string, body?: object, timeout = 1500): Promise<Response> {
  return fetch(URL_BASE + path, {
    redirect: 'error', signal: AbortSignal.timeout(timeout),
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
}

async function warmModel(model: string, modelfile: string, env: NodeJS.ProcessEnv): Promise<void> {
  const running = async () => (await ollama('/api/version').catch(() => undefined))?.ok === true;
  const localEnv = { ...env, OLLAMA_HOST: URL_BASE };
  if (!(await running())) {
    const child = spawn('ollama', ['serve'], { detached: true, stdio: 'ignore', windowsHide: true, env: localEnv });
    let failure: Error | undefined;
    child.on('error', (error) => { failure = error; });
    child.unref();
    for (let attempt = 0; attempt < 20; attempt++) {
      await delay(250);
      if (failure) throw failure;
      if (await running()) break;
    }
    if (!(await running())) throw new Error('Ollama did not start on loopback');
  }
  const installed = await ollama('/api/show', { model });
  if (installed.status === 404) {
    await runFile('ollama', ['create', model, '-f', modelfile], { env: localEnv, windowsHide: true, timeout: 240_000 });
  } else if (!installed.ok) {
    throw new Error(`Ollama model lookup returned HTTP ${installed.status}`);
  }
  const loaded = await ollama('/api/generate', { model, stream: false, keep_alive: NANO_KEEP_ALIVE, options: { num_ctx: NANO_MIN_CONTEXT } }, 60_000);
  if (!loaded.ok) throw new Error(`Ollama model load returned HTTP ${loaded.status}`);
  await loaded.json();
}

export async function startNano(project: Project, ctx: Context): Promise<{ loaded: boolean; configured: string[]; issues: string[] }> {
  const { root } = project.repo;
  const dir = join(project.dir, 'nano');
  const backups = join(dir, 'backups');
  const modelfile = join(dir, 'Modelfile');
  const profile = nanoProfile(ctx.env);
  const issues: string[] = [];
  const configured: string[] = [];
  let loaded = false;
  mkdirSync(dir, { recursive: true });
  save(modelfile, profile.modelfile);

  const warming = warmModel(profile.name, modelfile, ctx.env).then(() => { loaded = true; }, (error: unknown) => {
    issues.push(`Nano model: ${error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'Ollama is missing from PATH' : error instanceof Error ? error.message : String(error)}`);
  });
  try {
    const db = openDatabase(root);
    try {
      extractMemories(project, db);
      const snapshot = toMarkdown(buildContext(project, db, { task: 'Repository orientation', maxTokens: 500 }));
      const rules = nanoStandards(root);
      save(join(dir, 'conventions.md'), rules);
      save(join(dir, 'context.md'), snapshot);
      const guidance = 'For repository work, call the Tokenistt Nano project_context tool with the current task before editing. Check changed code against repository standards and run the relevant checks. The standards_review tool can offer advisory findings.';
      const ruleExcerpt = rules.length > 2500
        ? `${rules.slice(0, 2500)}\n\nRead .tokenistt/nano/conventions.md for the full snapshot.`
        : rules;
      save(join(dir, 'session-context.md'), [guidance, ruleExcerpt, snapshot].filter(Boolean).join('\n\n'));
    } finally {
      db.close();
    }
  } catch (error) {
    issues.push(`Nano project context: ${error instanceof Error ? error.message : String(error)}`);
  }
  const args = [BIN, 'mcp', '--nano', '--project-dir', root];
  for (const agent of ['codex', 'claude-code'] as const) {
    try {
      if (agent === 'codex') configureCodex(root, args, backups);
      else await configureClaude(root, args, ctx.env);
      const adapter = adapterFor(agent);
      const target = adapter.hookTargets(root, ctx.env.TOKENISTT_HOME ?? homedir()).find((item) => item.scope === 'project');
      if (target) {
        const plan = planConnect(adapter, target, hookCommand(agent));
        if (plan.changed) applyPlan(target, plan.after, new Date(), backups);
      }
      configured.push(agent);
    } catch (error) {
      issues.push(`${agent}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await warming;
  return { loaded, configured, issues };
}
