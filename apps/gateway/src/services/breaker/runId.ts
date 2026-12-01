/** Which agent run does a request belong to? */

export interface RunRef {
  runId: string;
  /** False when the client sent no id and the whole key is treated as one run. */
  named: boolean;
}

const SAFE = /^[A-Za-z0-9_.:-]{1,128}$/;
const safe = (v: unknown): string | undefined => {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && SAFE.test(s) ? s : undefined;
};

/** Claude Code puts its session id in metadata.user_id, as a JSON string (older builds: `..._session_<id>`). */
function fromMetadata(body: unknown): string | undefined {
  const userId = (body as { metadata?: { user_id?: unknown } } | null | undefined)?.metadata?.user_id;
  if (typeof userId !== 'string') return undefined;
  try {
    const id = safe((JSON.parse(userId) as { session_id?: unknown }).session_id);
    if (id) return id;
  } catch { /* not JSON */ }
  return safe(/_session_([0-9a-f-]{36})$/.exec(userId)?.[1]);
}

export function resolveRunId(headers: Record<string, unknown>, body: unknown, virtualKeyId: bigint): RunRef {
  const id = safe(headers['x-tokenistt-run']) ?? safe(headers['x-claude-code-session-id']) ?? fromMetadata(body);
  return id ? { runId: id, named: true } : { runId: `key-${virtualKeyId}`, named: false };
}
