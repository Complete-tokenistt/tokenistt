/**
 * Sends summaries to your gateway when sync is on. It is opt-in, and sends what is listed in buildPayload and nothing
 * else: repo-relative paths, no prompts, no source, no transcripts. A failed send moves no cursor, so nothing is lost
 * offline and the next run covers the gap. The gateway's upserts make a repeat harmless.
 */
import type { ApiClient } from '../api/client.js';
import { readPrices, refresh, summarize, type SessionRow, type SessionSummary } from '../agents/sessions.js';
import { GraphIndex } from '../graph/query.js';
import { readMetadata } from '../graph/store.js';
import type { Database } from '../store/db.js';
import type { Project } from '../store/project.js';
import type { Memory } from '../memory/store.js';

const MAX_SESSIONS = 200;
const MAX_MEMORIES = 500;
const MAX_FILES = 500;
const INGEST_BATCH = 500;

type Ack = { kind: 'session' | 'memory' | 'graph' | 'ledger'; key: string; revision: string };

function acknowledge(db: Database, destination: string, records: Ack[]): void {
  const insert = db.prepare(`INSERT INTO sync_acknowledgments (destination, kind, record_key, revision)
    VALUES (?, ?, ?, ?) ON CONFLICT (destination, kind, record_key) DO UPDATE
    SET revision = MAX(revision, excluded.revision)`);
  db.exec('BEGIN');
  try {
    for (const record of records) insert.run(destination, record.kind, record.key, record.revision);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function sessionPayload(s: SessionSummary): Record<string, unknown> {
  return {
    agent: s.agent, session_id: s.id, branch: s.branch, state: s.state, started_at: s.startedAt, ended_at: s.endedAt, last_event_at: s.lastEventAt, models: s.models.slice(0, 20),
    tokens: s.tokens ? { input: s.tokens.input, output: s.tokens.output, cache_read: s.tokens.cacheRead, cache_creation: s.tokens.cacheCreation, total: s.tokens.total, requests: s.tokens.requests } : null,
    cost_usd: s.cost.costUsd, cost_source: s.cost.source, counts: s.counts,
    changed_files: [...s.files.created, ...s.files.modified, ...s.files.deleted].slice(0, MAX_FILES),
  };
}

function graphPayload(db: Database): Record<string, unknown> | null {
  const metadata = readMetadata(db);
  if (!metadata) return null;
  const index = GraphIndex.load(db);
  const modules = [...index.nodes.values()].filter((n) => n.type === 'module').slice(0, 500).map((m) => ({
    name: m.name,
    path: m.path ?? '.',
    files: m.path && m.path !== '.' ? [...index.nodes.values()].filter((n) => n.type === 'file' && n.path?.startsWith(`${m.path}/`)).length : metadata.files.total,
    dependencies: index.relations(m.id, 200).outgoing.filter((r) => r.edge === 'DEPENDS_ON' && r.type === 'module').map((r) => r.name),
  }));
  return { stats: { nodes: metadata.nodes, edges: metadata.edges, files: metadata.files.total }, modules };
}

export interface SyncPlan {
  payload: Record<string, unknown>;
  sessions: number;
  memories: number;
  graph: boolean;
  records: Ack[];
  more: boolean;
}

/** Preview the next batch without changing its acknowledgments. */
export function buildPayload(project: Project, db: Database, now = Date.now(), destination = ''): SyncPlan {
  refresh(project.repo.root, db);
  return buildBatch(project, db, destination, now, readPrices(project.repo.root));
}

function buildBatch(project: Project, db: Database, destination: string, now: number, prices: ReturnType<typeof readPrices>): SyncPlan {
  const sessionRows = db.prepare(`SELECT s.* FROM agent_sessions s LEFT JOIN sync_acknowledgments a
    ON a.destination = ? AND a.kind = 'session' AND a.record_key = s.key
    WHERE a.revision IS NULL OR a.revision < s.last_event_at
    ORDER BY s.last_event_at, s.key LIMIT ?`).all(destination, MAX_SESSIONS + 1) as unknown as SessionRow[];
  const memoryRows = db.prepare(`SELECT m.* FROM memories m LEFT JOIN sync_acknowledgments a
    ON a.destination = ? AND a.kind = 'memory' AND a.record_key = m.id
    WHERE a.revision IS NULL OR a.revision < m.updated_at
    ORDER BY m.updated_at, m.id LIMIT ?`).all(destination, MAX_MEMORIES + 1) as unknown as Memory[];
  const pendingSessions = sessionRows.slice(0, MAX_SESSIONS);
  const sessions = pendingSessions.map(row => summarize(db, row, now, prices));
  const memories = memoryRows.slice(0, MAX_MEMORIES);
  const metadata = readMetadata(db);
  const graphAck = db.prepare(`SELECT revision FROM sync_acknowledgments
    WHERE destination = ? AND kind = 'graph' AND record_key = ''`).get(destination) as { revision: string } | undefined;
  const graphFresh = !!metadata && (!graphAck || graphAck.revision < metadata.generatedAt);
  const repo = project.repo;
  const payload = {
    schema_version: 1,
    repository: { project_key: project.config.projectId, name: project.config.name, ...(repo.branch ? { branch: repo.branch } : {}), ...(repo.commit ? { commit: repo.commit } : {}) },
    ...(graphFresh ? { graph: graphPayload(db) } : {}),
    sessions: sessions.map(sessionPayload),
    memories: memories.map((m) => ({
      // Edits make a new row but mean the same fact, so the key is the fact's where it has one.
      key: (m.dedupe_key ?? m.id).slice(0, 200), category: m.category, content: m.content.slice(0, 4000), source_kind: m.source_kind, source_ref: m.source_ref.slice(0, 500), status: m.status, updated_at: m.updated_at,
    })),
  };
  const records: Ack[] = [
    ...pendingSessions.map(row => ({ kind: 'session' as const, key: row.key, revision: row.last_event_at })),
    ...memories.map(row => ({ kind: 'memory' as const, key: row.id, revision: row.updated_at })),
  ];
  if (graphFresh) records.push({ kind: 'graph', key: '', revision: metadata.generatedAt });
  return {
    payload, sessions: sessions.length, memories: memories.length, graph: graphFresh, records,
    more: sessionRows.length > MAX_SESSIONS || memoryRows.length > MAX_MEMORIES,
  };
}

export interface SyncResult {
  sessions: number;
  memories: number;
  graph: boolean;
  more: boolean;
  ledgerEvents: { accepted: number; duplicate: number; rejected: number; skippedProxied: number; skippedNoModel: number } | null;
}

const PROVIDER: Record<string, string> = { 'claude-code': 'anthropic', codex: 'openai' };

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/**
 * Opt-in, for API-billed usage only: agent usage goes to the gateway's ledger, where it counts toward budgets. A session
 * that already ran through this gateway is skipped, or it would be counted twice.
 */
export async function sendLedger(project: Project, db: Database, client: ApiClient): Promise<NonNullable<SyncResult['ledgerEvents']>> {
  const out = { accepted: 0, duplicate: 0, rejected: 0, skippedProxied: 0, skippedNoModel: 0 };
  const gatewayHost = hostOf(client.baseUrl);
  const rows = db.prepare(`SELECT u.session_key, u.request_id, u.model, u.at, u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_creation_tokens, s.agent, s.session_id, s.proxy_host, s.started_at
    FROM agent_usage u JOIN agent_sessions s ON s.key = u.session_key
    WHERE NOT EXISTS (SELECT 1 FROM sync_acknowledgments a WHERE a.destination = ? AND a.kind = 'ledger'
      AND a.record_key = json_array(u.session_key, u.request_id))`).all(client.syncDestination) as Array<{ session_key: string; request_id: string; model: string | null; at: string | null; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; agent: string; session_id: string; proxy_host: string | null; started_at: string }>;
  const eligible = rows.filter((r) => {
    if (r.proxy_host && r.proxy_host === gatewayHost) { out.skippedProxied++; return false; }
    if (!r.model || !PROVIDER[r.agent]) { out.skippedNoModel++; return false; }
    return true;
  });
  for (let i = 0; i < eligible.length; i += INGEST_BATCH) {
    const batch = eligible.slice(i, i + INGEST_BATCH);
    const res = await client.post<{ results: Array<{ status: string }> }>('key', '/v1/ingest/events', {
      schema_version: 1, source: 'cli',
      events: batch.map((r) => ({
        event_id: `agent.${r.session_id}.${r.request_id}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128),
        // A transcript line without a usable time falls back to the session start.
        occurred_at: r.at && !Number.isNaN(Date.parse(r.at)) ? new Date(r.at).toISOString() : r.started_at,
        provider: PROVIDER[r.agent], model: r.model, input_tokens: r.input_tokens, output_tokens: r.output_tokens, cached_tokens: r.cache_read_tokens, cache_creation_tokens: r.cache_creation_tokens,
        attribution: { project: project.config.name, session: r.session_id, feature: `agent:${r.agent}` },
      })),
    }, { idempotent: true });
    const records: Ack[] = [];
    batch.forEach((r, j) => {
      const status = res.results[j]?.status;
      if (status === 'accepted') out.accepted++;
      else if (status === 'duplicate') out.duplicate++;
      else out.rejected++;
      if (status === 'accepted' || status === 'duplicate') {
        records.push({ kind: 'ledger', key: JSON.stringify([r.session_key, r.request_id]), revision: '' });
      }
    });
    acknowledge(db, client.syncDestination, records);
  }
  return out;
}

export async function runSync(project: Project, db: Database, client: ApiClient): Promise<SyncResult> {
  const plan = buildPayload(project, db, Date.now(), client.syncDestination);
  await client.post('key', '/v1/sync', plan.payload, { idempotent: true });
  acknowledge(db, client.syncDestination, plan.records);
  const ledgerEvents = project.config.sync.ledger ? await sendLedger(project, db, client) : null;
  return { sessions: plan.sessions, memories: plan.memories, graph: plan.graph, more: plan.more, ledgerEvents };
}
