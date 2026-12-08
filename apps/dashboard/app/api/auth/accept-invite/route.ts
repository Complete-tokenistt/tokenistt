import { NextRequest, NextResponse } from 'next/server';
import { forbiddenResponse, hashPassword, isOpenMode } from '@/lib/auth';
import { getPool } from '@/lib/db';
import { dbUnavailable } from '@/lib/db-unavailable';
import { hashInvitation } from '@/lib/invitations';
import type { MemberRole } from '@/lib/invitation-roles';

export async function POST(req: NextRequest) {
  if (isOpenMode()) return forbiddenResponse('Enable sign-in to accept invitations.');
  const body = await req.json().catch(() => null);
  const token = body?.token;
  const password = body?.password;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      typeof password !== 'string' || password.length < 12 || password.length > 128) {
    return NextResponse.json({ error: { message: 'Use an invitation link and a password of 12–128 characters.' } }, { status: 400 });
  }

  const digest = hashInvitation(token);
  try {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const { rows: [invite] } = await client.query<{
        public_id: string; organization_id: string; email: string; role: MemberRole;
      }>(`DELETE FROM organization_invitations WHERE token_hash = $1 AND expires_at > now()
          RETURNING public_id::text, organization_id::text, email, role`, [digest]);
      if (!invite) {
        await client.query('ROLLBACK');
        return invalidInvitation();
      }

      // Login takes an email without an organization. Serialize accepts across organizations.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tokenistt-member:${invite.email}`]);
      const { rowCount } = await client.query(
        'SELECT 1 FROM users WHERE lower(email) = $1 AND password_hash IS NOT NULL LIMIT 1', [invite.email]
      );
      if (rowCount) {
        await client.query('ROLLBACK');
        return NextResponse.json({ error: { message: 'This email already has a sign-in on this installation.' } }, { status: 409 });
      }

      const passwordHash = await hashPassword(password);
      const { rows: [user] } = await client.query(`
        INSERT INTO users (organization_id, email, display_name, password_hash, role)
        VALUES ($1, $2, $3, $4, $5) RETURNING public_id::text
      `, [invite.organization_id, invite.email, invite.email.split('@')[0], passwordHash, invite.role]);
      await client.query(`
        INSERT INTO audit_log (organization_id, actor, action, entity_type, entity_id)
        VALUES ($1, $2, 'invitation.accept', 'invitation', $3)
      `, [invite.organization_id, user.public_id, invite.public_id]);
      await client.query('COMMIT');
      return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch {
    return dbUnavailable();
  }
}

function invalidInvitation() {
  return NextResponse.json({ error: { message: 'This invitation has expired or has already been used.' } }, { status: 404 });
}
