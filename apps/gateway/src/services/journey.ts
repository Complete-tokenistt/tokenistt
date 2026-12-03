
import { getPool } from '../db/pool.js';

export const topics = ['pricing', 'features', 'integrations', 'support', 'off_topic', 'other'] as const;
type Topic = typeof topics[number];
type LinkKind = 'visitor_lead' | 'lead_customer';

export async function linkJourney(org: string, kind: LinkKind, from: string, to: string) {
  const db = getPool();
  const args = [org, kind, from, to];
  const inserted = await db.query(
    `INSERT INTO journey_links (organization_id, kind, from_id, to_id)
     SELECT $1, $2, $3, $4
     WHERE ($2 = 'visitor_lead' AND EXISTS (
       SELECT 1 FROM transactions WHERE organization_id = $1 AND metadata->>'visitor' = $3
     )) OR ($2 = 'lead_customer' AND EXISTS (
       SELECT 1 FROM journey_links WHERE organization_id = $1 AND kind = 'visitor_lead' AND to_id = $3
     ))
     ON CONFLICT DO NOTHING`, args,
  );
  if (inserted.rowCount) return 'created';
  const { rows } = await db.query(
    'SELECT to_id FROM journey_links WHERE organization_id = $1 AND kind = $2 AND from_id = $3',
    args.slice(0, 3),
  );
  if (!rows.length) return 'missing';
  return rows[0].to_id === to ? 'unchanged' : 'conflict';
}

export async function labelJourney(org: string, session: string, topic: Topic) {
  const result = await getPool().query(
    `INSERT INTO journey_topics (organization_id, session_id, topic)
     SELECT $1, $2, $3 WHERE EXISTS (
       SELECT 1 FROM transactions WHERE organization_id = $1
         AND metadata->>'visitor' IS NOT NULL AND metadata->>'session' = $2
     )
     ON CONFLICT (organization_id, session_id) DO UPDATE
       SET topic = EXCLUDED.topic, updated_at = now()`, [org, session, topic],
  );
  return Boolean(result.rowCount);
}

type Period = { since: string; until: string; liveOnly: boolean };
type Report = 'summary' | 'people' | 'topics' | 'timeline';

// Resolve identity at read time. The cohort starts at a visitor's first eligible chat,
// while conversions use the latest links so previously recorded costs follow that identity.
const cohort = `
WITH calls AS (
  SELECT request_id, created_at, provider, model, status, cost_usd AS cost,
         metadata->>'visitor' AS visitor, metadata->>'session' AS session_id,
         COALESCE(feature, metadata->>'journey_feature', '') = 'topic-classifier' AS overhead,
         COALESCE(environment, metadata->>'journey_environment', '') = 'simulated' AS simulated,
         COALESCE(metadata->>'cost_status', '') = 'COST_UNAVAILABLE' AS unpriced
  FROM transactions
  WHERE organization_id = $1 AND metadata->>'visitor' IS NOT NULL AND created_at < $3
    AND endpoint IN ('/v1/chat/completions', '/chat/completions', '/v1/messages', '/messages')
    AND (NOT $4::boolean OR COALESCE(environment, metadata->>'journey_environment', '') <> 'simulated')
), visitors AS (
  SELECT visitor, min(created_at) AS first_seen
  FROM calls WHERE NOT overhead GROUP BY visitor
), journey AS (
  SELECT v.*, vl.to_id AS lead, lc.to_id AS customer,
         vl.occurred_at AS lead_at, lc.occurred_at AS customer_at,
         CASE WHEN lc.to_id IS NOT NULL THEN 'customer.' || lc.to_id
              WHEN vl.to_id IS NOT NULL THEN 'lead.' || vl.to_id
              ELSE 'visitor.' || v.visitor END AS id
  FROM visitors v
  LEFT JOIN journey_links vl ON vl.organization_id = $1 AND vl.kind = 'visitor_lead' AND vl.from_id = v.visitor
  LEFT JOIN journey_links lc ON lc.organization_id = $1 AND lc.kind = 'lead_customer' AND lc.from_id = vl.to_id
), cohort_people AS (
  SELECT DISTINCT id FROM journey WHERE first_seen >= $2
), spend AS (
  SELECT c.*, j.id, j.lead, j.customer, j.first_seen
  FROM calls c JOIN journey j USING (visitor)
)
`;

const reports: Record<Report, string> = {
  summary: `
    SELECT (SELECT count(*)::int FROM journey WHERE first_seen >= $2) AS visitors,
           count(DISTINCT lead)::int AS leads, count(DISTINCT customer)::int AS customers,
           COALESCE(sum(cost) FILTER (WHERE NOT overhead), 0)::float8 AS chat_cost,
           COALESCE(sum(cost) FILTER (WHERE overhead), 0)::float8 AS classifier_cost,
           (sum(CASE WHEN overhead THEN 0 ELSE cost END) / NULLIF(count(DISTINCT lead), 0))::float8 AS cost_per_lead,
           (sum(CASE WHEN overhead THEN 0 ELSE cost END) / NULLIF(count(DISTINCT customer), 0))::float8 AS cost_per_customer,
           (COALESCE(sum(cost) FILTER (WHERE NOT overhead AND lead IS NULL), 0)
             / NULLIF(sum(cost) FILTER (WHERE NOT overhead), 0))::float8 AS waste_share,
           count(*) FILTER (WHERE unpriced)::int AS unpriced,
           COALESCE(bool_or(simulated), false) AS includes_simulated
    FROM spend WHERE first_seen >= $2`,
  people: `
    SELECT id, count(DISTINCT visitor)::int AS visitors, COALESCE(sum(cost), 0)::float8 AS cost,
           count(*) FILTER (WHERE unpriced)::int AS unpriced, min(first_seen) AS first_seen
    FROM spend JOIN cohort_people USING (id) GROUP BY id ORDER BY cost DESC, id LIMIT $5 OFFSET $6`,
  topics: `
    , sessions AS (
      SELECT s.session_id, COALESCE(t.topic, 'unlabelled') AS topic,
             COALESCE(sum(s.cost) FILTER (WHERE NOT s.overhead), 0) AS cost,
             count(*) FILTER (WHERE s.unpriced AND NOT s.overhead) AS unpriced,
             bool_or(s.lead IS NOT NULL AND NOT s.overhead) AS reached_lead,
             bool_or(s.customer IS NOT NULL AND NOT s.overhead) AS reached_customer
      FROM spend s LEFT JOIN journey_topics t ON t.organization_id = $1 AND t.session_id = s.session_id
      WHERE s.session_id IS NOT NULL AND s.first_seen >= $2 GROUP BY s.session_id, t.topic HAVING bool_or(NOT s.overhead)
    )
    SELECT topic, count(*)::int AS conversations, sum(cost)::float8 AS cost, sum(unpriced)::int AS unpriced,
           count(*) FILTER (WHERE reached_lead)::int AS leads, count(*) FILTER (WHERE reached_customer)::int AS customers
    FROM sessions GROUP BY topic ORDER BY cost DESC, topic`,
  timeline: `
    , events AS (
      SELECT request_id AS event_id, created_at AS at, 'call' AS kind, visitor, model AS detail, cost::float8, unpriced
      FROM spend JOIN cohort_people USING (id) WHERE id = $5
      UNION ALL
      SELECT 'lead.' || visitor, lead_at, 'lead', visitor, lead, NULL::float8, false FROM journey JOIN cohort_people USING (id) WHERE id = $5 AND lead_at IS NOT NULL
      UNION ALL
      SELECT DISTINCT 'customer.' || customer, customer_at, 'customer', NULL::text, customer, NULL::float8, false
      FROM journey JOIN cohort_people USING (id) WHERE id = $5 AND customer_at IS NOT NULL
    )
    SELECT * FROM events ORDER BY at DESC, event_id LIMIT $6 OFFSET $7`,
};

export async function journeyReport(org: string, period: Period, report: Report, page: { limit: number; offset: number }, id?: string) {
  const args: (string | boolean | number)[] = [org, period.since, period.until, period.liveOnly];
  if (report === 'timeline' && id) args.push(id);
  if (report === 'people' || report === 'timeline') args.push(page.limit, page.offset);
  const { rows } = await getPool().query(cohort + reports[report], args);
  return report === 'summary' ? rows[0] : rows;
}
