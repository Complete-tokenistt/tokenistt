import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { forbiddenResponse, getSessionFromRequest, isOpenMode, unauthorizedResponse } from '@/lib/auth';
import { getPool } from '@/lib/db';
import { dbUnavailable } from '@/lib/db-unavailable';
import { hashInvitation } from '@/lib/invitations';
import { memberRoles } from '@/lib/invitation-roles';
import { can } from '@/lib/rbac';

export async function POST(req: NextRequest) {
  if (isOpenMode()) return forbiddenResponse('Enable sign-in to invite teammates.');
  const session = getSessionFromRequest(req);
  if (!session) return unauthorizedResponse();
  if (!can(session.role, 'users:write')) return forbiddenResponse();

  const body = await req.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const role = body?.role;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !memberRoles.some((value) => value === role)) {
    return NextResponse.json({ error: { message: 'Enter a valid email and member role.' } }, { status: 400 });
  }
  if (role === 'admin' && session.role !== 'owner') return forbiddenResponse('Only owners can invite administrators.');

  const token = randomBytes(32).toString('base64url');
  try {
    const { rows } = await getPool().query<{ expires_at: string }>(`
      WITH invitation AS (
        INSERT INTO organization_invitations (organization_id, email, role, token_hash, expires_at)
        SELECT organization_id, $2, $3, $4, now() + interval '24 hours'
        FROM users
        WHERE organization_id = $1 AND public_id::text = $5 AND password_hash IS NOT NULL
          AND (role = 'owner' OR (role = 'admin' AND $3 <> 'admin'))
        ON CONFLICT (organization_id, email) DO UPDATE
        SET role = EXCLUDED.role, token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at
        RETURNING public_id, expires_at
      ), audit AS (
        INSERT INTO audit_log (organization_id, actor, action, entity_type, entity_id)
        SELECT $1, $5, 'invitation.create', 'invitation', public_id::text FROM invitation
      )
      SELECT expires_at::text FROM invitation
    `, [session.orgId, email, role, hashInvitation(token), session.sub]);
    if (!rows.length) return forbiddenResponse();
    return NextResponse.json({ token, expiresAt: rows[0].expires_at }, {
      status: 201, headers: { 'Cache-Control': 'no-store' },
    });
  } catch {
    return dbUnavailable();
  }
}
