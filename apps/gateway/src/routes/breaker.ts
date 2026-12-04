/**
 * Management endpoints of the runaway breaker, registered on the management router so they share its
 * auth, permission check, organization scoping and audit trail.
 */
import type { Request, RequestHandler, Router } from 'express';
import type { Permission } from '../middleware/adminAuth.js';
import { breaker } from '../services/breaker/index.js';
import { getSettings, saveSettings, listTrips, getTrip, decideTrip, reopenTrip, reviewFlag, type TripStatus } from '../services/breaker/repo.js';
import { DEFAULT_SETTINGS, type Settings } from '../services/breaker/types.js';

export interface RouteHelpers {
  endpoint: (permission: Permission, handler: (req: Request, org: string) => Promise<unknown>) => readonly [RequestHandler, RequestHandler];
  fail: (status: number, message: string) => never;
  audit: (req: Request, org: string, action: string, entityType: string, entityId: string | undefined, before: unknown, after: unknown) => void;
  limitOf: (req: Request) => number;
}

const STATUSES: TripStatus[] = ['flagged', 'open', 'resumed', 'killed', 'expired'];
const MODES = ['off', 'alert_only', 'enforce'];

export function registerBreakerRoutes(router: Router, { endpoint, fail, audit, limitOf }: RouteHelpers): void {
  const owned = async (org: string, id: string) => (await getTrip(org, id)) ?? fail(404, 'Trip not found');

  router.get('/breaker/trips', ...endpoint('spend:read', async (req, org) => {
    const status = req.query.status === undefined ? undefined : String(req.query.status);
    if (status && !STATUSES.includes(status as TripStatus)) fail(400, `status must be one of: ${STATUSES.join(', ')}`);
    return listTrips(org, status as TripStatus | undefined, limitOf(req));
  }));

  router.get('/breaker/trips/:id', ...endpoint('spend:read', async (req, org) => owned(org, String(req.params.id))));

  router.patch('/breaker/trips/:id/review', ...endpoint('approvals:decide', async (req, org) => {
    const id = String(req.params.id);
    const before = await owned(org, id);
    const expected = req.body?.expected_behavior;
    if (typeof expected !== 'boolean') fail(400, 'expected_behavior must be a boolean.');
    if (!await reviewFlag(org, id, expected)) fail(409, 'Only alert-only trips can be reviewed.');
    audit(req, org, 'breaker.review', 'breaker_trip', id,
      { expected_behavior: before.expected_behavior }, { expected_behavior: expected });
    return { expected_behavior: expected };
  }));

  for (const [verb, status] of [['resume', 'resumed'], ['kill', 'killed']] as const) {
    router.post(`/breaker/trips/:id/${verb}`, ...endpoint('approvals:decide', async (req, org) => {
      const id = String(req.params.id);
      await owned(org, id);
      const row = (await decideTrip(org, id, status, req.principal!.actor))
        ?? fail(409, 'This trip is no longer open (already decided, expired, or only flagged).');
      try {
        await breaker[verb](row, org);
      } catch (err) {
        // The run state did not change, so the record must not say it did.
        await reopenTrip(org, id);
        console.error('[Breaker] could not apply the decision:', err instanceof Error ? err.message : err);
        fail(503, 'Could not update the run state. The trip is still open; try again.');
      }
      audit(req, org, `breaker.${verb}`, 'breaker_trip', id, { status: 'open' }, { status, run_id: row.run_id, rule: row.rule });
      return row;
    }));
  }

  router.get('/breaker/settings', ...endpoint('spend:read', async (_req, org) => getSettings(org)));

  router.patch('/breaker/settings', ...endpoint('policies:write', async (req, org) => {
    const { mode, thresholds, cooldownSeconds } = req.body ?? {};
    if (mode !== undefined && !MODES.includes(mode)) fail(400, `mode must be one of: ${MODES.join(', ')}`);
    if (thresholds !== undefined) {
      if (typeof thresholds !== 'object' || thresholds === null || Array.isArray(thresholds)) fail(400, 'thresholds must be an object.');
      for (const [rule, value] of Object.entries(thresholds)) {
        if (!Object.hasOwn(DEFAULT_SETTINGS.thresholds, rule)) fail(400, `Unknown rule "${rule}".`);
        if (value !== null && !(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
          fail(400, `Threshold "${rule}" must be a positive number, or null to turn the rule off.`);
        }
      }
    }
    if (cooldownSeconds !== undefined && !(Number.isInteger(cooldownSeconds) && cooldownSeconds >= 60 && cooldownSeconds <= 86_400)) {
      fail(400, 'cooldownSeconds must be a whole number from 60 to 86400.');
    }
    const before = await getSettings(org);
    const after = await saveSettings(org, { mode, thresholds, cooldownSeconds } as Partial<Settings>, req.principal!.actor);
    breaker.invalidateSettings(org);
    audit(req, org, 'breaker.settings', 'breaker_settings', org, before, after);
    return after;
  }));
}
