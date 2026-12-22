import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest, unauthorizedResponse } from "@/lib/auth";
import { getPool } from "@/lib/db";
import { dbUnavailable } from "@/lib/db-unavailable";

/**
 * GET /api/providers/virtual-key
 * Returns an active virtual key for the organization.
 */
export async function GET(req: NextRequest) {
  const session = getSessionFromRequest(req);
  if (!session) return unauthorizedResponse();
  if (!process.env.DATABASE_URL) return dbUnavailable();

  try {
    const pool = getPool();
    const { rows } = await pool.query<{
      id: string;
      name: string;
      key_prefix: string;
      has_real_key: boolean;
    }>(
      `
      SELECT id::text, name, key_prefix,
             COALESCE(metadata->>'real_api_key' <> '', false) AS has_real_key
      FROM virtual_keys
      WHERE organization_id = $1 AND status = 'active'
      ORDER BY created_at DESC, id DESC
      LIMIT 1
      `,
      [session.orgId]
    );

    if (rows.length === 0) {
      return NextResponse.json({ success: true, key: null });
    }

    const row = rows[0];
    return NextResponse.json({
      success: true,
      key: {
        id: row.id,
        name: row.name,
        prefix: row.key_prefix,
        hasRealKey: row.has_real_key,
      },
    });
  } catch (err: any) {
    console.error("[/api/providers/virtual-key] DB error:", err.message);
    return dbUnavailable();
  }
}

