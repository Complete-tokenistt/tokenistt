import { NextRequest, NextResponse } from "next/server";
import { getPool, isDbAvailable } from "@/lib/db";
import { getSessionFromRequest, unauthorizedResponse } from "@/lib/auth";
import { dbUnavailable } from "@/lib/db-unavailable";
import { CHATBOT_PRESETS, type ChatbotEconomics } from "@/lib/chatbot-economics";

export async function GET(req: NextRequest) {
  const session = getSessionFromRequest(req);
  if (!session) return unauthorizedResponse();

  const dbUp = await isDbAvailable();
  if (!dbUp) return dbUnavailable();

  try {
    const pool = getPool();
    if (req.nextUrl.searchParams.get("view") === "chatbots") {
      const { rows } = await pool.query<{
        id: ChatbotEconomics["id"]; completed: string; priced: string; spend: string; average: string | null;
      }>(
        `WITH completed AS (
           SELECT COALESCE(p.slug, t.project_tag) AS chatbot, t.cost_usd, t.cost_status
             FROM transactions t
             LEFT JOIN projects p ON p.id = t.project_id AND p.organization_id = t.organization_id
            WHERE t.organization_id = $1 AND t.created_at >= now() - interval '30 days'
              AND t.created_at <= now() AND t.status = 'success'
         )
         SELECT chatbot AS id, count(*)::text AS completed,
                count(*) FILTER (WHERE cost_status = 'ok')::text AS priced,
                COALESCE(sum(cost_usd) FILTER (WHERE cost_status = 'ok'), 0)::text AS spend,
                avg(cost_usd) FILTER (WHERE cost_status = 'ok') AS average
           FROM completed
          WHERE chatbot = ANY($2::text[])
          GROUP BY chatbot`,
        [session.orgId, CHATBOT_PRESETS.map(item => item.id)],
      );
      const chatbots: ChatbotEconomics[] = CHATBOT_PRESETS.map(({ id }) => {
        const row = rows.find(item => item.id === id);
        return {
          id,
          completed: Number(row?.completed ?? 0),
          priced: Number(row?.priced ?? 0),
          spend: Number(row?.spend ?? 0),
          costPerReply: row?.average == null ? null : Number(row.average),
        };
      });
      return NextResponse.json({ chatbots, updatedAt: new Date().toISOString() }, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS unit_metrics (
        id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        public_id       uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
        organization_id bigint NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        project_id      bigint REFERENCES projects(id) ON DELETE SET NULL,
        metric_name     text NOT NULL,
        feature_tag     text,
        metric_count    integer NOT NULL,
        period_start    date NOT NULL,
        period_end      date NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now()
      );
    `);

    const { rows } = await pool.query(
      `SELECT 
        um.id::text,
        um.public_id::text,
        um.metric_name AS label,
        COALESCE(um.feature_tag, 'general') AS feature,
        um.metric_count,
        um.period_start,
        um.period_end,
        COALESCE((
          SELECT SUM(t.cost_usd)::float
          FROM transactions t
          WHERE t.organization_id = um.organization_id
            AND t.created_at >= um.period_start
            AND t.created_at <= um.period_end + interval '1 day'
        ), 0.0) AS total_spend
       FROM unit_metrics um
       WHERE um.organization_id = $1
       ORDER BY um.created_at DESC`,
      [session.orgId]
    );

    if (rows.length === 0) {
      return NextResponse.json({ metrics: [] });
    }

    const calculated = rows.map((r: any, idx: number) => {
      const count = r.metric_count || 1;
      const costPerUnit = count > 0 ? r.total_spend / count : 0;
      return {
        id: idx + 1,
        label: r.label,
        feature: r.feature,
        value: Math.round(costPerUnit * 1000) / 1000,
        unit: "$",
        confidence: r.total_spend > 0 ? "measured" : "estimated",
        dataSource: "ledger + outcome count",
        freshness: "live",
        trend: [costPerUnit],
      };
    });

    return NextResponse.json({ metrics: calculated });
  } catch (err: any) {
    console.error("[/api/unit-economics GET error]:", err.message);
    return dbUnavailable();
  }
}

export async function POST(req: NextRequest) {
  const session = getSessionFromRequest(req);
  if (!session) return unauthorizedResponse();

  try {
    const body = await req.json();
    const { metric_name, feature_tag, metric_count, period_start, period_end } = body;

    if (!metric_name || !metric_count) {
      return NextResponse.json({ error: "metric_name and metric_count are required" }, { status: 400 });
    }

    const dbUp = await isDbAvailable();
    if (!dbUp) return dbUnavailable();

    const pool = getPool();
    const today = new Date().toISOString().slice(0, 10);
    const { rows } = await pool.query(
      `INSERT INTO unit_metrics (
        organization_id, metric_name, feature_tag, metric_count, period_start, period_end
      ) VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id::text, public_id::text, metric_name, metric_count`,
      [
        session.orgId,
        metric_name,
        feature_tag || null,
        Number(metric_count),
        period_start || today,
        period_end || today,
      ]
    );

    return NextResponse.json({ success: true, metric: rows[0] });
  } catch (err: any) {
    console.error("[/api/unit-economics POST error]:", err.message);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

