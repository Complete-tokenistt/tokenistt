/**
 * lib/spend-scope.ts — whose spend a dashboard session may read.
 *
 * Roles with `spend:read_all` (owner, admin, finance, viewer) see the whole organization. Everyone
 * else sees only usage booked to virtual keys they own or created. Mirrors the gateway's
 * `spendScope` in apps/gateway/src/middleware/adminAuth.ts.
 */
import { NextResponse } from 'next/server';
import { can } from './rbac';
import type { AuthSession } from './auth';

export type SpendScope = 'organization' | 'self';

export function spendScope(session: Pick<AuthSession, 'role'>): SpendScope {
  return can(session.role, 'spend:read_all') ? 'organization' : 'self';
}

/**
 * Visibility as one bound query parameter: null for organization-wide readers, otherwise the
 * caller's user public id ('' when the session names no user, which matches no key).
 */
export function viewerParam(session: Pick<AuthSession, 'role' | 'sub'>): string | null {
  return spendScope(session) === 'organization' ? null : session.sub || '';
}

/** SQL predicate: `keyIdCol` is a virtual key the viewer bound at parameter `n` owns or created (any key when null). */
export function visibleKeySql(keyIdCol: string, n: number): string {
  const p = `$${n}`;
  return `(${p}::text IS NULL OR ${keyIdCol} IN (
    SELECT vk_s.id FROM virtual_keys vk_s
      JOIN users u_s ON u_s.id IN (vk_s.owner_user_id, vk_s.created_by) AND u_s.organization_id = vk_s.organization_id
     WHERE u_s.public_id::text = ${p}))`;
}

/** 403 for sessions without organization-wide spend; null when the caller may proceed. */
export function requireOrgSpend(session: Pick<AuthSession, 'role'>): NextResponse | null {
  if (spendScope(session) === 'organization') return null;
  return NextResponse.json(
    { error: 'This report covers the whole organization. Your role can see only your own usage.' },
    { status: 403 },
  );
}
