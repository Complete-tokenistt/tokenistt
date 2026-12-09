/**
 * Pure loop detectors. No I/O. They read the request's own history, and only hashes, tool names and counts
 * ever leave this file.
 */
import { createHash } from 'node:crypto';

export interface ToolLoop {
  /** Identical turns in a row at the end of the history. */
  count: number;
  signature: string;
  toolNames: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** JSON with sorted object keys. `drop` removes keys that vary without changing meaning. */
function canonical(v: unknown, drop?: string): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x, drop)).join(',')}]`;
  if (isObj(v)) {
    return `{${Object.keys(v).filter((k) => k !== drop && v[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k], drop)}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

const parsed = (s: unknown): unknown => {
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch { return s; }
};

interface Turn {
  calls: Map<string, { name: string; args: string }>;
  entries: string[];
  names: Set<string>;
}

export function detectToolLoop(messages: unknown): ToolLoop | null {
  if (!Array.isArray(messages)) return null;
  let turns: Turn[] = [];
  let open: Turn | null = null;

  const answer = (id: unknown, content: unknown, isError: boolean) => {
    const call = typeof id === 'string' ? open?.calls.get(id) : undefined;
    if (!open || !call) return;
    open.entries.push(canonical([call.name, call.args, isError, canonical(content, 'cache_control')]));
    open.names.add(call.name);
  };

  for (const m of messages) {
    if (!isObj(m)) continue;
    const blocks = Array.isArray(m.content) ? m.content.filter(isObj) : [];

    if (m.role === 'assistant') {
      const calls: Turn['calls'] = new Map();
      for (const b of blocks) {
        if (b.type === 'tool_use' && typeof b.id === 'string') calls.set(b.id, { name: String(b.name), args: canonical(b.input) });
      }
      for (const c of Array.isArray(m.tool_calls) ? m.tool_calls.filter(isObj) : []) {
        const fn = isObj(c.function) ? c.function : null;
        if (fn && typeof c.id === 'string') calls.set(c.id, { name: String(fn.name), args: canonical(parsed(fn.arguments)) });
      }
      if (calls.size) {
        open = { calls, entries: [], names: new Set() };
        turns.push(open);
      }
    } else if (m.role === 'tool') {
      answer(m.tool_call_id, m.content, false);
    } else if (m.role === 'user') {
      const results = blocks.filter((b) => b.type === 'tool_result');
      if (results.length) {
        for (const b of results) answer(b.tool_use_id, b.content, b.is_error === true);
      } else if ((typeof m.content === 'string' && m.content.trim()) || blocks.length) {
        // A person said something new: whatever happened before is no longer an unattended loop.
        turns = [];
        open = null;
      }
    }
    // system / developer entries are injected by clients and say nothing about progress
  }

  const done = turns.filter((t) => t.entries.length);
  const last = done[done.length - 1];
  if (!last) return null;
  const sign = (t: Turn) => sha(canonical([...t.entries].sort()));
  const signature = sign(last);
  let count = 1;
  while (count < done.length && sign(done[done.length - 1 - count]) === signature) count++;
  return { count, signature, toolNames: [...last.names].sort() };
}

/** Identifies a request that is repeated word for word, such as a client stuck retrying. */
export function requestFingerprint(body: unknown): string {
  const b = isObj(body) ? body : {};
  return sha(canonical([b.model, b.system, b.messages], 'cache_control'));
}
