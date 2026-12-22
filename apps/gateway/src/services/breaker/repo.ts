/** SQL for breaker settings and trips. Every query is scoped to one organization. */
import { getPool } from '../../db/pool.js';
import { DEFAULT_SETTINGS, KILL_SECONDS, type Rule, type Settings } from './types.js';
import type { NewTrip } from './trips.js';

export type TripStatus = 'flagged' | 'open' | 'resumed' | 'killed' | 'expired';

export interface RunTotals {
  requests: number;
  tokens: number;
  costUsd: number;
  /** False when some of the run's requests had no catalog price. */
  costComplete: boolean;
}

export interface TripRow {
  id: string;
  virtual_key_id: string;
  run_id: string;
  rule: Rule;
  scope: 'run' | 'key';
  mode: string;
  status: TripStatus;
  reason: string;
  evidence: Record<string, unknown>;
  snapshot: RunTotals;
  hit_count: number;
  tripped_at: string;
  expires_at: string;
  decided_by: string | null;
  decided_at: string | null;
  expected_behavior: boolean | null;
}

export interface LinkedSession {
  agent: string;
  branch: string | null;
  state: string;
  changed_files: unknown;
  counts: unknown;
  repository: string;
  repository_id: string;
  session_id: string;
}

/** An unanswered trip past its expiry reads as expired, whether or not the row was rewritten yet. */
const STATUS = `CASE WHEN status IN ('open','flagged') AND expires_at <= now() THEN 'expired' ELSE status END`;
const FIELDS = (status: string) => `public_id::text AS id, virtual_key_id::text, run_id, rule, scope, mode, ${status} AS status, reason,
  evidence, snapshot, hit_count, tripped_at, expires_at, decided_by, decided_at, expected_behavior`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getSettings(orgId: string): Promise<Settings> {
  const { rows } = await getPool().query(
    'SELECT mode, thresholds, cooldown_seconds FROM breaker_settings WHERE organization_id = $1', [orgId]);
  const r = rows[0];
  if (!r) return { ...DEFAULT_SETTINGS, thresholds: { ...DEFAULT_SETTINGS.thresholds } };
  return { mode: r.mode, thresholds: { ...DEFAULT_SETTINGS.thresholds, ...r.thresholds }, cooldownSeconds: r.cooldown_seconds };
}

export async function saveSettings(orgId: string, patch: Partial<Settings>, actor: string): Promise<Settings> {
  await getPool().query(
    `INSERT INTO breaker_settings AS s (organization_id, mode, thresholds, cooldown_seconds, updated_by)
     VALUES ($1, COALESCE($2, 'alert_only'), COALESCE($3::jsonb, '{}'::jsonb), COALESCE($4::int, 900), $5)
     ON CONFLICT (organization_id) DO UPDATE SET
       mode = COALESCE($2, s.mode),
       thresholds = s.thresholds || COALESCE($3::jsonb, '{}'::jsonb),
       cooldown_seconds = COALESCE($4::int, s.cooldown_seconds),
       updated_at = now(), updated_by = $5`,
    [orgId, patch.mode ?? null, patch.thresholds ? JSON.stringify(patch.thresholds) : null, patch.cooldownSeconds ?? null, actor]);
  return getSettings(orgId);
}

/**
 * Records a trip and says whether it is news. A repeat flag only raises the hit count. A stop is always news:
 * the caller has just claimed the run's marker, so any live row for this run and rule is out of date (a flag
 * from alert_only, or a stop whose marker was lost). It takes the new id, so the id in the 403 can be resumed.
 */
export async function insertTrip(t: NewTrip): Promise<boolean> {
  const pool = getPool();
  await pool.query(
    `UPDATE breaker_trips SET status = 'expired'
      WHERE organization_id = $1 AND virtual_key_id = $2 AND run_id = $3 AND rule = $4 AND scope = $5
        AND status IN ('flagged','open','killed') AND expires_at <= now()`,
    [t.organizationId, t.virtualKeyId, t.runId, t.rule, t.scope]);
  const { rows } = await pool.query(
    `INSERT INTO breaker_trips (public_id, organization_id, virtual_key_id, run_id, rule, scope, mode, status, reason, evidence, snapshot, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id, virtual_key_id, run_id, rule, scope) WHERE status IN ('flagged','open','killed')
     DO UPDATE SET
       hit_count  = CASE WHEN EXCLUDED.status = 'open' THEN 1 ELSE breaker_trips.hit_count + 1 END,
       public_id  = CASE WHEN EXCLUDED.status = 'open' THEN EXCLUDED.public_id ELSE breaker_trips.public_id END,
       status     = CASE WHEN EXCLUDED.status = 'open' THEN EXCLUDED.status ELSE breaker_trips.status END,
       mode       = CASE WHEN EXCLUDED.status = 'open' THEN EXCLUDED.mode ELSE breaker_trips.mode END,
       reason     = CASE WHEN EXCLUDED.status = 'open' THEN EXCLUDED.reason ELSE breaker_trips.reason END,
       evidence   = CASE WHEN EXCLUDED.status = 'open' THEN EXCLUDED.evidence ELSE breaker_trips.evidence END,
       snapshot   = CASE WHEN EXCLUDED.status = 'open' THEN EXCLUDED.snapshot ELSE breaker_trips.snapshot END,
       expires_at = CASE WHEN EXCLUDED.status = 'open' THEN EXCLUDED.expires_at ELSE breaker_trips.expires_at END,
       tripped_at = CASE WHEN EXCLUDED.status = 'open' THEN now() ELSE breaker_trips.tripped_at END,
       decided_by = CASE WHEN EXCLUDED.status = 'open' THEN NULL ELSE breaker_trips.decided_by END,
       decided_at = CASE WHEN EXCLUDED.status = 'open' THEN NULL ELSE breaker_trips.decided_at END
     RETURNING (xmax = 0 OR public_id::text = $1::text) AS inserted`,
    [t.publicId, t.organizationId, t.virtualKeyId, t.runId, t.rule, t.scope, t.mode,
     t.mode === 'enforce' ? 'open' : 'flagged', t.reason, JSON.stringify(t.evidence), JSON.stringify(t.snapshot), t.expiresAt]);
  return rows[0]?.inserted === true;
}

export async function bumpHit(orgId: string, publicId: string): Promise<void> {
  await getPool().query('UPDATE breaker_trips SET hit_count = hit_count + 1 WHERE organization_id = $1 AND public_id::text = $2', [orgId, publicId]);
}

export async function listTrips(orgId: string, status?: TripStatus, limit = 50): Promise<TripRow[]> {
  const { rows } = await getPool().query<TripRow>(
    `SELECT ${FIELDS(STATUS)} FROM breaker_trips
      WHERE organization_id = $1 AND ($2::text IS NULL OR ${STATUS} = $2)
      ORDER BY breaker_trips.tripped_at DESC, breaker_trips.id DESC LIMIT $3`,
    [orgId, status ?? null, limit]);
  return rows;
}

export async function getTrip(orgId: string, publicId: string): Promise<(TripRow & { session: LinkedSession | null }) | null> {
  if (!UUID.test(publicId)) return null;
  const pool = getPool();
  const { rows } = await pool.query<TripRow>(`SELECT ${FIELDS(STATUS)} FROM breaker_trips WHERE organization_id = $1 AND public_id = $2`, [orgId, publicId]);
  if (!rows[0]) return null;
  const session = await pool.query<LinkedSession>(
    `SELECT s.agent, s.branch, s.state, s.changed_files, s.counts, s.session_id,
            r.public_id::text AS repository_id, r.name AS repository
       FROM agent_sessions s JOIN code_repositories r ON r.id = s.repository_id
      WHERE s.organization_id = $1 AND r.organization_id = $1 AND s.session_id = $2
      ORDER BY s.last_event_at DESC LIMIT 1`,
    [orgId, rows[0].run_id]);
  return { ...rows[0], session: session.rows[0] ?? null };
}

export async function reviewFlag(org: string, id: string, expected: boolean): Promise<boolean> {
  const result = await getPool().query(
    `UPDATE breaker_trips SET expected_behavior = $3
      WHERE organization_id = $1 AND public_id = $2 AND mode = 'alert_only'`,
    [org, id, expected]);
  return result.rowCount === 1;
}

/** Undoes a decision whose effect on the run state could not be applied. */
export async function reopenTrip(orgId: string, publicId: string): Promise<void> {
  await getPool().query(
    `UPDATE breaker_trips SET status = 'open', decided_by = NULL, decided_at = NULL
      WHERE organization_id = $1 AND public_id::text = $2 AND status IN ('resumed','killed')`,
    [orgId, publicId]);
}

/** Only an unexpired open trip can be decided. */
export async function decideTrip(orgId: string, publicId: string, status: 'resumed' | 'killed', actor: string): Promise<TripRow | null> {
  if (!UUID.test(publicId)) return null;
  const { rows } = await getPool().query<TripRow>(
    `UPDATE breaker_trips SET status = $3, decided_by = $4, decided_at = now(),
            expires_at = CASE WHEN $3 = 'killed' THEN now() + make_interval(secs => $5) ELSE expires_at END
      WHERE organization_id = $1 AND public_id = $2 AND status = 'open' AND expires_at > now()
      RETURNING ${FIELDS('status')}`,
    [orgId, publicId, status, actor, KILL_SECONDS]);
  return rows[0] ?? null;
}
