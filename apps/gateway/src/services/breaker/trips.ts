/** What happens when a run trips: record, audit, alert, notify, count. All detached from the request. */
import { getPool } from '../../db/pool.js';
import { logDecision } from '../auditLogger.js';
import { notifyAll } from '../notify.js';
import { metrics } from '../metrics.js';
import { insertTrip, bumpHit, type RunTotals } from './repo.js';
import type { Rule } from './types.js';

export interface NewTrip {
  publicId: string;
  organizationId: string;
  virtualKeyId: string;
  runId: string;
  rule: Rule;
  scope: 'run' | 'key';
  mode: 'alert_only' | 'enforce';
  reason: string;
  evidence: Record<string, unknown>;
  snapshot: RunTotals;
  expiresAt: Date;
}

export interface TripSink {
  opened(t: NewTrip): void;
  hit(orgId: string, publicId: string): void;
}

const report = (err: unknown) => console.error('[Breaker] could not record a trip:', err instanceof Error ? err.message : err);

async function record(t: NewTrip): Promise<void> {
  metrics.increment('tokenistt_breaker_trips_total', 1, { rule: t.rule, mode: t.mode });
  if (!(await insertTrip(t))) return;
  const stopped = t.mode === 'enforce';
  logDecision({
    organizationId: t.organizationId, kind: 'breaker', subjectId: t.publicId, decision: stopped ? 'trip' : 'would_trip',
    reason: t.reason, metadata: { rule: t.rule, scope: t.scope, run_id: t.runId },
  });
  const title = stopped ? 'Agent run stopped' : 'Agent run looks runaway';
  const channels = await notifyAll({
    title, text: t.reason, severity: stopped ? 'critical' : 'warn',
    fields: { Run: t.runId, Rule: t.rule, 'Trip ID': t.publicId },
  });
  await getPool().query(
    `INSERT INTO budget_alerts (organization_id, severity, title, message, channels, metadata) VALUES ($1,$2,$3,$4,$5,$6)`,
    [t.organizationId, stopped ? 'critical' : 'warn', title, `${t.reason} (run ${t.runId})`, JSON.stringify(channels),
     JSON.stringify({ source: 'breaker', trip_id: t.publicId, run_id: t.runId, rule: t.rule })]);
}

export const dbTripSink: TripSink = {
  opened(t) {
    record(t).catch(report);
  },
  hit(orgId, publicId) {
    bumpHit(orgId, publicId).catch(report);
  },
};
