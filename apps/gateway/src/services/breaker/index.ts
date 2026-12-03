/** The gateway's breaker instance and the glue between it and the HTTP routes. */
import type { Request, Response } from 'express';
import type { AuthContext } from '../../db/auth.js';
import type { TransactionPayload } from '../../db/transactionLogger.js';
import { createBreaker, type CheckResult, type Observation } from './engine.js';
import { defaultRunStore } from './store.js';
import { getSettings } from './repo.js';
import { dbTripSink } from './trips.js';

export const breaker = createBreaker({ store: defaultRunStore, loadSettings: getSettings, sink: dbTripSink });

export type Blocked = Extract<CheckResult, { action: 'block' }>;

/**
 * Checks a request after auth, policy and budgets. Marks the request with its run so its usage is counted,
 * and returns the block when the run is held. Does nothing without a database.
 */
export async function guardRequest(auth: AuthContext, req: Request, res: Response): Promise<Blocked | null> {
  if (!process.env.DATABASE_URL || !auth.organizationId) return null;
  const result = await breaker.check({
    auth, headers: req.headers as Record<string, unknown>, body: req.body,
    requestId: String(res.getHeader('x-tokenistt-request-id') ?? ''),
  });
  auth.breakerRunId = result.runId;
  if (result.action === 'block') return result;
  if (result.action === 'flag') res.setHeader('x-tokenistt-breaker', `would_trip; rule=${result.rule}`);
  return null;
}

/** 403 on purpose: agent clients retry a 429, which would keep a stuck run going. */
export function blockBody(b: Blocked, flavor: 'openai' | 'anthropic'): object {
  const error = { type: 'permission_error', code: 'circuit_open', trip_id: b.tripId, rule: b.rule, message: b.reason };
  return flavor === 'anthropic' ? { type: 'error', error } : { error };
}

const TEMPORARY = new Set(['UPSTREAM_429', 'UPSTREAM_502', 'UPSTREAM_503', 'UPSTREAM_504', 'UPSTREAM_529']);

/** What a ledger row says about its run. Rows the gateway answered itself say nothing about the agent. */
export function observationFrom(p: TransactionPayload): Observation | null {
  const run = p.auth.breakerRunId;
  if (!run || p.errorCode === 'circuit_open' || p.provider === 'governance' || p.provider === 'cache') return null;
  const native = p.endpoint === '/v1/messages'; // its input count already leaves cache reads out
  const input = native ? p.promptTokens : Math.max(0, p.promptTokens - (p.cacheReadTokens ?? 0));
  const costStatus = p.costStatus ?? (p.metadata as { cost_status?: unknown } | undefined)?.cost_status;
  return {
    orgId: p.auth.organizationId.toString(),
    keyId: p.auth.virtualKeyId.toString(),
    runId: run,
    freshTokens: input + p.completionTokens,
    costUsd: p.costUsd,
    priced: costStatus !== 'COST_UNAVAILABLE',
    failed: p.status !== 'success',
    transient: TEMPORARY.has(p.errorCode ?? ''),
  };
}
