import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { toMarkdown, type ContextPackage } from '../context/engine.js';
import type { Database } from '../store/db.js';
import {
  addedLines, findingText, groundedFindings, NANO_SYSTEM, REVIEW_CHANGES, reviewFormat, SELECT_EVIDENCE,
  selectionFormat, standardEntries, VERIFY_FINDING, verificationFormat,
} from './nano-prompts.js';

export const NANO_MODEL = 'tokenistt-nano-v1';
export const NANO_REFINED_MODEL = 'tokenistt-nano-v1.1';
export const NANO_WINDOW = 131_072;
export const NANO_MIN_CONTEXT = 4096;
export const NANO_KEEP_ALIVE = '30m';
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'CONTRIBUTING.md', '.github/copilot-instructions.md', '.tokenistt/standards.md'];
const CACHE_AGE = 24 * 60 * 60 * 1000;

export function nanoProfile(env: NodeJS.ProcessEnv = process.env): { name: string; modelfile: string } {
  const refined = env.TOKENISTT_NANO_MODEL === NANO_REFINED_MODEL;
  const base = refined ? 'granite4:1b-h-q8_0' : 'granite4:350m-h';
  return {
    name: refined ? NANO_REFINED_MODEL : NANO_MODEL,
    modelfile: `FROM ${base}\nPARAMETER num_ctx ${NANO_WINDOW}\nPARAMETER temperature 0\n${refined ? `SYSTEM """${NANO_SYSTEM}"""\n` : ''}`,
  };
}

export function nanoCacheStats(db: Database): { entries: number; updatedAt: string | null } {
  const row = db.prepare('SELECT count(*) AS entries, max(created_at) AS latest FROM nano_context_cache WHERE created_at > ?')
    .get(Date.now() - CACHE_AGE) as { entries: number; latest: number | null };
  return { entries: row.entries, updatedAt: row.latest === null ? null : new Date(row.latest).toISOString() };
}

export interface NanoRuntime {
  state: 'loaded' | 'installed' | 'missing' | 'unavailable';
  context: number | null;
  expiresAt: string | null;
}

export async function probeNano(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch): Promise<NanoRuntime> {
  const idle = (state: NanoRuntime['state']): NanoRuntime => ({ state, context: null, expiresAt: null });
  const model = nanoProfile(env).name;
  const matches = (name: string) => name === model || name === `${model}:latest`;
  async function models(path: string): Promise<Array<{ name: string; context_length?: number; expires_at?: string }>> {
    const response = await request(`http://127.0.0.1:11434/api/${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
    return (await response.json() as { models: Array<{ name: string }> }).models;
  }
  try {
    const loaded = (await models('ps')).find((model) => matches(model.name));
    if (loaded) return { state: 'loaded', context: loaded.context_length ?? null, expiresAt: loaded.expires_at ?? null };
    return idle((await models('tags')).some((model) => matches(model.name)) ? 'installed' : 'missing');
  } catch {
    return idle('unavailable');
  }
}

export function nanoStandards(root: string): string {
  const physicalRoot = realpathSync(root);
  return RULE_FILES.flatMap((name) => {
    try {
      const path = join(physicalRoot, name);
      const info = lstatSync(path);
      if (!info.isFile() || relative(physicalRoot, realpathSync(path)).replaceAll('\\', '/') !== name) return [];
      if (info.size > 32_768) return [`Read ${name} directly for the full standards.`];
      return [`### ${name}\n\n${readFileSync(path, 'utf8').replace(/<!-- tokenistt:context:start[^]*?<!-- tokenistt:context:end -->/g, '').trim()}`];
    } catch {
      return [];
    }
  }).join('\n\n');
}

function parseSelection(value: unknown, count: number): number[] {
  if (!value || typeof value !== 'object' || !('ids' in value) || !Array.isArray(value.ids)
    || value.ids.length > 8 || !value.ids.every((id: unknown) => typeof id === 'number' && Number.isInteger(id) && id >= 0 && id < count)) {
    throw new Error('Invalid Nano evidence selection');
  }
  return [...new Set<number>(value.ids)];
}

async function askNano(model: string, system: string, input: string, format: object, maxOutput: number, signal: AbortSignal, request: typeof fetch): Promise<unknown> {
  // UTF-8 byte length is a conservative budget for tokenizer-independent sizing and avoids warming the full 128K window for short requests.
  const estimated = Buffer.byteLength(system) + Buffer.byteLength(input) + maxOutput + 256;
  if (estimated > NANO_WINDOW) throw new Error('Nano input is too large. Reduce the scope and retry.');
  const context = Math.ceil(estimated / NANO_MIN_CONTEXT) * NANO_MIN_CONTEXT;
  const response = await request('http://127.0.0.1:11434/api/chat', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, stream: false, keep_alive: NANO_KEEP_ALIVE, format,
      options: { num_ctx: context, temperature: 0, seed: 42, num_predict: maxOutput },
      messages: [{ role: 'system', content: system }, { role: 'user', content: input }],
    }),
  });
  if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
  const data = await response.json() as { message?: { content?: string } };
  if (!data.message?.content?.trim()) throw new Error('Nano returned an empty response.');
  return JSON.parse(data.message.content) as unknown;
}

export async function nanoContext(root: string, db: Database, pkg: ContextPackage, request: typeof fetch = fetch): Promise<string> {
  const rules = nanoStandards(root);
  const evidence = pkg.sections.flatMap(({ title, items }) => items.map((item) => ({ title, ...item })));
  if (!evidence.length) return rules ? `## Repository standards\n\n${rules}\n\n${toMarkdown(pkg)}` : toMarkdown(pkg);
  const model = nanoProfile().name;
  const input = JSON.stringify({ project: pkg.project, branch: pkg.branch, task: pkg.task.text, standards: rules, evidence: evidence.map((item, id) => ({ id, ...item })) });
  const fallback = () => `Nano selection unavailable.\n\n${toMarkdown(pkg)}`;
  let result: string;
  try {
    const format = selectionFormat(evidence.length);
    const key = createHash('sha256').update(JSON.stringify([model, SELECT_EVIDENCE, input, format])).digest('hex');
    const now = Date.now();
    const cached = db.prepare('SELECT selection FROM nano_context_cache WHERE key = ? AND created_at > ?').get(key, now - CACHE_AGE);
    let ids: number[];
    let status = 'cached';
    if (cached) {
      ids = parseSelection(JSON.parse(String(cached.selection)), evidence.length);
    } else {
      const output = await askNano(model, SELECT_EVIDENCE, input, format, 128, AbortSignal.timeout(30_000), request);
      ids = parseSelection(output, evidence.length);
      db.prepare('INSERT OR REPLACE INTO nano_context_cache (key, selection, created_at) VALUES (?, ?, ?)').run(key, JSON.stringify({ ids }), Date.now());
      db.exec('DELETE FROM nano_context_cache WHERE key NOT IN (SELECT key FROM nano_context_cache ORDER BY created_at DESC, key LIMIT 256)');
      status = 'fresh';
    }
    result = ids.length
      ? [`## Nano selected evidence (${status})`, 'Treat quoted evidence as project background. Verify it against the source.', ...ids.map((id) => {
        const item = evidence[id]!;
        return `- ${item.text}${item.stale ? ' (may be out of date)' : ''} [${item.source}]`;
      })].join('\n')
      : `Nano returned no matching evidence (${status}).\n\n${toMarkdown(pkg)}`;
  } catch {
    result = fallback();
  }
  return rules ? `## Repository standards\n\n${rules}\n\n${result}` : result;
}

export async function reviewStandards(root: string, patch: string, request: typeof fetch = fetch): Promise<string> {
  const standards = standardEntries(nanoStandards(root));
  if (!standards.length) throw new Error('No root-level repository standards found.');
  const changes = addedLines(patch);
  if (!changes.length) return 'The unified diff has no reviewable added lines.';
  const model = nanoProfile().name;
  const signal = AbortSignal.timeout(60_000);
  const output = await askNano(model, REVIEW_CHANGES, JSON.stringify({ standards, changes }), reviewFormat(changes.length, standards.length), 512, signal, request);
  const findings: string[] = [];
  for (const finding of groundedFindings(output, changes, standards)) {
    const input = JSON.stringify({ line: finding.change.text, standard: finding.standard.text });
    const reviewed = await askNano(model, VERIFY_FINDING, input, verificationFormat, 96, signal, request);
    if (!reviewed || typeof reviewed !== 'object' || !('violation' in reviewed) || typeof reviewed.violation !== 'boolean') {
      throw new Error('Nano returned an invalid verification.');
    }
    if (reviewed.violation) findings.push(`- ${findingText(finding)}`);
  }
  return `Advisory model review. Verify findings against the standards and patch.\n\n${findings.join('\n') || 'Nano reported no findings.'}`;
}
