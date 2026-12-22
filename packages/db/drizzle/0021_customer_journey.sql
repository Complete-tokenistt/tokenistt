
CREATE TABLE journey_links (
  organization_id bigint NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('visitor_lead', 'lead_customer')),
  from_id text NOT NULL,
  to_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, kind, from_id)
);

CREATE TABLE journey_topics (
  organization_id bigint NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  topic text NOT NULL CHECK (topic IN ('pricing', 'features', 'integrations', 'support', 'off_topic', 'other')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, session_id)
);

CREATE INDEX idx_transactions_journey_visitor ON transactions (organization_id, (metadata->>'visitor'))
  WHERE metadata->>'visitor' IS NOT NULL;
