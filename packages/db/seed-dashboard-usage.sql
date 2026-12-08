-- Local dashboard demo. Run after the demo organization has been seeded.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tokenistt-dashboard-demo'));

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = 1 AND slug = 'local') THEN
    RAISE EXCEPTION 'Expected the Local workspace at organization 1';
  END IF;
  IF (SELECT count(*) FROM workspaces WHERE organization_id = 1
      AND cost_center IN ('CC-4401-Support', 'CC-1001-Eng')) <> 2 THEN
    RAISE EXCEPTION 'Seed the Support and Engineering demo workspaces first';
  END IF;
END $$;

UPDATE workspaces
SET budget_cap_usd = CASE cost_center WHEN 'CC-4401-Support' THEN 10 ELSE 15 END
WHERE organization_id = 1 AND cost_center IN ('CC-4401-Support', 'CC-1001-Eng')
  AND budget_cap_usd IN (500, 1500);

UPDATE budgets
SET cap_usd = CASE scope_type WHEN 'organization' THEN 25 ELSE 10 END
WHERE organization_id = 1
  AND ((scope_type = 'organization' AND name = 'Company-wide AI spend' AND cap_usd = 2000)
    OR (scope_type = 'team' AND name = 'Support team' AND cap_usd = 300));

UPDATE virtual_keys
SET budget_cap_usd = CASE name WHEN 'support-bot-key' THEN 8 ELSE 14 END
WHERE organization_id = 1
  AND ((name = 'demo-key' AND budget_cap_usd = 200)
    OR (name = 'support-bot-key' AND budget_cap_usd = 100));

UPDATE budget_alerts
SET message = CASE
  WHEN title = 'Budget warn: team budget at 84.2%' THEN 'Historical demo alert: Support used $8.42 of its $10.00 cap.'
  WHEN title = 'WARNING: Approaching Budget Limit' THEN 'Historical demo alert: Engineering used $8.50 of its $10.00 cap.'
  ELSE 'Historical demo alert: Engineering used $10.50 of its $10.00 cap.'
END
WHERE organization_id = 1 AND message IN (
  'Support team has used $252.60 of $300.00 this month.',
  'Actor developer-1 for CC-Engineering: used $85.00 of $100.00 (85.0%).',
  'Actor developer-1 for CC-Engineering: used $105.00 of $100.00 (105.0%).'
);

WITH models(slot, provider, model, input_rate, output_rate) AS (
  VALUES (0, 'openai', 'gpt-4o', 2.50, 10.00),
         (1, 'anthropic', 'claude-3-5-sonnet', 3.00, 15.00),
         (2, 'openai', 'gpt-4o-mini', 0.15, 0.60),
         (3, 'groq', 'llama-3.3-70b', 0.59, 0.79)
), fixtures AS (
  SELECT
    'dashboard-demo-' || (current_date - d) || '-' || i AS request_id,
    greatest(date_trunc('day', now()) - d * interval '1 day',
             now() - d * interval '1 day' - i * interval '2 minutes') AS created_at,
    m.provider, m.model, m.input_rate, m.output_rate,
    1900 + (i * 317) % 4000 AS input_tokens,
    300 + (i * 93) % 900 AS output_tokens,
    CASE WHEN i % 3 = 0 THEN 700 ELSE 0 END AS cache_read,
    CASE WHEN i % 5 = 0 THEN 320 ELSE 0 END AS cache_creation,
    CASE WHEN i = 23 THEN 'error' WHEN i = 22 THEN 'rate_limited' ELSE 'success' END AS status,
    CASE WHEN i % 5 < 2 THEN 'CC-4401-Support' ELSE 'CC-1001-Eng' END AS cost_center,
    CASE WHEN i % 5 < 2 THEN 'support' ELSE 'platform' END AS team_slug,
    CASE WHEN i % 5 < 2 THEN 'support-bot' ELSE 'copilot' END AS project_slug,
    CASE WHEN i % 5 < 2 THEN 'support-bot-key' ELSE 'demo-key' END AS key_name,
    (ARRAY['support-triage', 'code-review', 'search', 'summaries'])[i % 4 + 1] AS feature,
    i
  FROM generate_series(0, 29) AS days(d)
  CROSS JOIN generate_series(0, 23) AS slots(i)
  JOIN models m ON m.slot = i % 4
), priced AS (
  SELECT *,
    CASE WHEN status = 'success' THEN round(((input_tokens - cache_read * 0.75) * input_rate) / 1000000, 6) ELSE 0 END AS input_cost,
    CASE WHEN status = 'success' THEN round(output_tokens * output_rate / 1000000, 6) ELSE 0 END AS output_cost
  FROM fixtures
), inserted AS (
  INSERT INTO transactions (
    organization_id, workspace_id, team_id, project_id, virtual_key_id, request_id, created_at, provider, model,
    cost_center, project_tag, actor, feature, repo, environment, cost_usd, input_cost_usd, output_cost_usd,
    prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_creation_tokens, duration_ms,
    status, error_code, shadow_ai_flag, metadata
  )
  SELECT 1, w.id, t.id, p.id, k.id, f.request_id, f.created_at, f.provider, f.model, f.cost_center,
    f.project_slug, 'dashboard-demo@demo.test', f.feature, 'demo-co/' || f.project_slug, 'demo',
    f.input_cost + f.output_cost, f.input_cost, f.output_cost, f.input_tokens, f.output_tokens,
    f.input_tokens + f.output_tokens, f.cache_read, f.cache_creation, 200 + (f.i * 137) % 1800,
    f.status, CASE f.status WHEN 'error' THEN 'provider_error' WHEN 'rate_limited' THEN 'rate_limited' END,
    f.i = 9, '{"synthetic":true,"fixture":"dashboard-demo"}'::jsonb
  FROM priced f
  JOIN workspaces w ON w.organization_id = 1 AND w.cost_center = f.cost_center
  JOIN teams t ON t.organization_id = 1 AND t.slug = f.team_slug
  JOIN projects p ON p.organization_id = 1 AND p.slug = f.project_slug
  LEFT JOIN LATERAL (
    SELECT id FROM virtual_keys WHERE organization_id = 1 AND name = f.key_name ORDER BY id LIMIT 1
  ) k ON true
  WHERE NOT EXISTS (SELECT 1 FROM transactions old WHERE old.request_id = f.request_id)
  RETURNING *
)
INSERT INTO hourly_spend (
  organization_id, provider, model, hour_bucket, request_count, total_tokens, input_tokens, output_tokens, cost_usd, error_count
)
SELECT organization_id, provider, model, date_trunc('hour', created_at), count(*), sum(total_tokens),
  sum(prompt_tokens), sum(completion_tokens), sum(cost_usd), count(*) FILTER (WHERE status <> 'success')
FROM inserted
GROUP BY organization_id, provider, model, date_trunc('hour', created_at)
ON CONFLICT (organization_id, provider, model, hour_bucket) DO UPDATE
SET request_count = hourly_spend.request_count + excluded.request_count,
    total_tokens = hourly_spend.total_tokens + excluded.total_tokens,
    input_tokens = hourly_spend.input_tokens + excluded.input_tokens,
    output_tokens = hourly_spend.output_tokens + excluded.output_tokens,
    cost_usd = hourly_spend.cost_usd + excluded.cost_usd,
    error_count = hourly_spend.error_count + excluded.error_count;

INSERT INTO provider_invoices (
  organization_id, provider, invoice_number, invoice_date, period_start, period_end,
  billed_amount_usd, net_amount_usd, status, metadata
)
SELECT 1, provider, 'DEMO-' || to_char(current_date, 'YYYY-MM'), current_date,
  date_trunc('month', now())::date, current_date, sum(cost_usd), sum(cost_usd),
  'reconciled', '{"synthetic":true,"fixture":"dashboard-demo"}'::jsonb
FROM transactions
WHERE organization_id = 1 AND created_at >= date_trunc('month', now())
  AND metadata->>'fixture' = 'dashboard-demo'
GROUP BY provider
ON CONFLICT (organization_id, provider, invoice_number) DO UPDATE
SET invoice_date = excluded.invoice_date, period_end = excluded.period_end,
    billed_amount_usd = excluded.billed_amount_usd, net_amount_usd = excluded.net_amount_usd
WHERE provider_invoices.metadata->>'fixture' = 'dashboard-demo';

WITH outcomes(metric_name, feature_tag, metric_count) AS (
  VALUES ('Demo support tickets resolved', 'support-triage', 48),
         ('Demo code reviews completed', 'code-review', 32),
         ('Demo search answers delivered', 'search', 91)
), period AS (
  SELECT date_trunc('month', now())::date AS starts, current_date AS ends
)
UPDATE unit_metrics u SET period_end = period.ends, metric_count = o.metric_count
FROM outcomes o, period
WHERE u.organization_id = 1 AND u.metric_name = o.metric_name AND u.period_start = period.starts;

INSERT INTO unit_metrics (organization_id, metric_name, feature_tag, metric_count, period_start, period_end)
SELECT 1, o.metric_name, o.feature_tag, o.metric_count, date_trunc('month', now())::date, current_date
FROM (VALUES ('Demo support tickets resolved', 'support-triage', 48),
             ('Demo code reviews completed', 'code-review', 32),
             ('Demo search answers delivered', 'search', 91)) AS o(metric_name, feature_tag, metric_count)
WHERE NOT EXISTS (
  SELECT 1 FROM unit_metrics u WHERE u.organization_id = 1 AND u.metric_name = o.metric_name
    AND u.period_start = date_trunc('month', now())::date
);

COMMIT;
