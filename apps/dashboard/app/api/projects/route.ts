import { NextRequest, NextResponse } from 'next/server';
import { getPool, isDbAvailable } from '@/lib/db';
import { getSessionFromRequest, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { can } from '@/lib/rbac';
import { dbUnavailable } from '@/lib/db-unavailable';

export async function GET(req: NextRequest) {
  const session = getSessionFromRequest(req);
  if (!session) return unauthorizedResponse();

  if (!(await isDbAvailable())) return dbUnavailable();

  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT 
        p.id::text,
        p.public_id::text,
        p.name,
        p.slug,
        p.environment,
        p.created_at,
        COALESCE(tm.name, 'Unassigned') AS team_name,
        COALESCE((
          SELECT SUM(t.cost_usd)::float FROM transactions t
          WHERE t.project_id = p.id AND t.organization_id = p.organization_id
        ), 0.0) AS total_spend,
        COALESCE((
          SELECT COUNT(*)::int FROM transactions t
          WHERE t.project_id = p.id AND t.organization_id = p.organization_id
        ), 0) AS request_count
       FROM projects p
       LEFT JOIN teams tm ON tm.id = p.team_id AND tm.organization_id = p.organization_id
       WHERE p.organization_id = $1
       ORDER BY p.name ASC`,
      [session.orgId]
    );

    return NextResponse.json({ projects: rows });
  } catch (err: any) {
    console.error('[Projects API GET Error]:', err.message);
    return NextResponse.json({ error: { message: err.message } }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const session = getSessionFromRequest(req);
  if (!session) return unauthorizedResponse();
  if (!can(session.role, 'users:write')) return forbiddenResponse();

  try {
    const body = await req.json();
    const { name, team_id, environment = 'production' } = body;

    if (!name) {
      return NextResponse.json({ error: { message: 'Project name is required' } }, { status: 400 });
    }

    const slug = body.slug || name.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 32);

    if (!(await isDbAvailable())) return dbUnavailable();

    const pool = getPool();
    const { rows } = await pool.query(
      `INSERT INTO projects (organization_id, team_id, name, slug, environment)
       SELECT $1, tm.id, $3, $4, $5
       FROM (VALUES ($2::text)) AS requested(team_id)
       LEFT JOIN teams tm ON tm.id::text = requested.team_id AND tm.organization_id = $1
       WHERE requested.team_id IS NULL OR tm.id IS NOT NULL
       RETURNING id::text, public_id::text, name, slug, environment`,
      [session.orgId, team_id ? String(team_id) : null, name, slug, environment]
    );

    if (!rows.length) {
      return NextResponse.json({ error: { message: 'Team not found' } }, { status: 404 });
    }

    return NextResponse.json({ success: true, project: rows[0] });
  } catch (err: any) {
    console.error('[Projects API POST Error]:', err.message);
    return NextResponse.json({ error: { message: err.message } }, { status: 500 });
  }
}

