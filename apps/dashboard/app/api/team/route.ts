import { NextRequest, NextResponse } from 'next/server';
import { dbUnavailable } from '@/lib/db-unavailable';
import { getPool } from '@/lib/db';
import { getSessionFromRequest, unauthorizedResponse } from '@/lib/auth';
import { requireOrgSpend } from "@/lib/spend-scope";
import { MODEL_LABELS } from '@/lib/format';
import type { MemberModelUsage, ModelTier, TeamView } from '@/lib/types';

function inferTier(model: string): ModelTier {
  if (/opus|gpt-4(?!o-mini)|o1/.test(model)) return 'frontier';
  if (/sonnet|gpt-4o(?!-mini)|claude-3-5/.test(model)) return 'standard';
  return 'cheap';
}

/** Organization-wide usage totals and a paginated member/actor breakdown. */
export async function GET(req: NextRequest) {
  const session = getSessionFromRequest(req);
  if (!session) return unauthorizedResponse();
  const orgOnly = requireOrgSpend(session);
  if (orgOnly) return orgOnly;
  if (!process.env.DATABASE_URL) return dbUnavailable();

  const query = req.nextUrl.searchParams;
  const search = (query.get('search') ?? '').trim().slice(0, 200);
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.get('limit')) || 50)));
  const offset = Math.min(1_000_000, Math.max(0, Math.trunc(Number(query.get('offset')) || 0)));
  const orgId = session.orgId;
  try {
    const pool = getPool();
    const [roster, totals, models] = await Promise.all([
      pool.query<{ total: number; members: Array<{
        id: string; email: string; name: string; role: string | null; identity: string;
        spend_usd: string; calls: string; tokens: string; last_active: string | null;
      }> }>(`
        WITH monthly AS (
          SELECT lower(actor) AS identity, sum(cost_usd)::text AS spend_usd,
                 count(*)::text AS calls, coalesce(sum(total_tokens), 0)::text AS tokens,
                 max(created_at)::text AS last_active
          FROM transactions WHERE organization_id = $1 AND status = 'success'
            AND created_at >= date_trunc('month', now()) AND actor IS NOT NULL
          GROUP BY lower(actor)
        ), people AS (
          SELECT DISTINCT ON (lower(email)) public_id::text AS id, email, display_name, role
          FROM users WHERE organization_id = $1 AND email IS NOT NULL
          ORDER BY lower(email), id
        ), roster AS (
          SELECT coalesce(p.id, 'actor:' || m.identity) AS id,
                 coalesce(p.email, m.identity) AS email,
                 coalesce(p.display_name, split_part(coalesce(p.email, m.identity), '@', 1)) AS name,
                 p.role, coalesce(lower(p.email), m.identity) AS identity,
                 coalesce(m.spend_usd, '0') AS spend_usd, coalesce(m.calls, '0') AS calls,
                 coalesce(m.tokens, '0') AS tokens, m.last_active
          FROM people p FULL OUTER JOIN monthly m ON lower(p.email) = m.identity
        ), filtered AS (
          SELECT * FROM roster WHERE $2 = '' OR strpos(lower(email), lower($2)) > 0 OR strpos(lower(name), lower($2)) > 0
        )
        SELECT (SELECT count(*)::int FROM filtered) AS total,
               coalesce((SELECT json_agg(page) FROM (
                 SELECT * FROM filtered ORDER BY spend_usd::numeric DESC, id LIMIT $3 OFFSET $4
               ) page), '[]'::json) AS members
      `, [orgId, search, limit, offset]),
      pool.query<{ spend: string; daily: string; tokens: string; calls: string; registered: number }>(`
        SELECT coalesce(sum(cost_usd), 0)::text AS spend,
               coalesce(sum(cost_usd) FILTER (WHERE created_at >= date_trunc('day', now())), 0)::text AS daily,
               coalesce(sum(total_tokens), 0)::text AS tokens, count(*)::text AS calls,
               (SELECT count(*)::int FROM users WHERE organization_id = $1 AND email IS NOT NULL) AS registered
        FROM transactions WHERE organization_id = $1 AND status = 'success' AND created_at >= date_trunc('month', now())
      `, [orgId]),
      pool.query<{ model: string; spend_usd: string }>(`
        SELECT model, sum(cost_usd)::text AS spend_usd FROM transactions
        WHERE organization_id = $1 AND status = 'success' AND created_at >= date_trunc('month', now())
        GROUP BY model ORDER BY sum(cost_usd) DESC
      `, [orgId]),
    ]);
    const page = roster.rows[0]!;
    const total = totals.rows[0]!;
    const memberModels = await pool.query<{ identity: string; model: string; spend_usd: string }>(`
      SELECT lower(actor) AS identity, model, sum(cost_usd)::text AS spend_usd FROM transactions
      WHERE organization_id = $1 AND status = 'success' AND created_at >= date_trunc('month', now())
        AND lower(actor) = ANY($2::text[]) GROUP BY lower(actor), model ORDER BY sum(cost_usd) DESC
    `, [orgId, page.members.map(member => member.identity)]);
    const byActor = new Map<string, MemberModelUsage[]>();
    for (const row of memberModels.rows) {
      const entries = byActor.get(row.identity) ?? [];
      entries.push({ model: row.model, label: MODEL_LABELS[row.model] ?? row.model, spendUsd: Number(row.spend_usd), tier: inferTier(row.model) });
      byActor.set(row.identity, entries);
    }
    const teamSpendUsd = Number(total.spend);
    const result: TeamView = {
      period: new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' }),
      members: page.members.map(row => ({
        id: row.id, name: row.name, email: row.email, role: row.role,
        spendUsd: Number(row.spend_usd), calls: Number(row.calls), tokens: Number(row.tokens),
        lastActive: row.last_active, models: byActor.get(row.identity) ?? [],
      })),
      totalMembers: page.total,
      registeredMembers: total.registered,
      offset, limit,
      teamSpendUsd, dailySpendUsd: Number(total.daily), teamTokens: Number(total.tokens), teamCalls: Number(total.calls),
      modelUsage: models.rows.map(row => ({
        model: row.model, label: MODEL_LABELS[row.model] ?? row.model, tier: inferTier(row.model),
        spendUsd: Number(row.spend_usd), sharePct: teamSpendUsd > 0 ? Number(row.spend_usd) / teamSpendUsd * 100 : 0,
      })),
    };
    return NextResponse.json(result);
  } catch (error) {
    console.error('[/api/team] DB error:', error instanceof Error ? error.message : String(error));
    return dbUnavailable();
  }
}
