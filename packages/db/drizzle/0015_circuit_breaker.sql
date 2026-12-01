-- =============================================================================
-- 0015_circuit_breaker.sql
-- Runaway-run breaker: per-organization settings and the trips it records. No prompts or tool
-- arguments are stored here, only hashes, tool names and counts. Safe to re-run.
-- =============================================================================

CREATE TABLE IF NOT EXISTS breaker_settings (
    organization_id  bigint PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    mode             text NOT NULL DEFAULT 'alert_only' CHECK (mode IN ('off','alert_only','enforce')),
    thresholds       jsonb NOT NULL DEFAULT '{}'::jsonb,
    cooldown_seconds integer NOT NULL DEFAULT 900 CHECK (cooldown_seconds BETWEEN 60 AND 86400),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    updated_by       text
);

CREATE TABLE IF NOT EXISTS breaker_trips (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    public_id       uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    organization_id bigint NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- no foreign key: a trip outlives a deleted key
    virtual_key_id  bigint NOT NULL,
    run_id          text NOT NULL,
    rule            text NOT NULL,
    scope           text NOT NULL DEFAULT 'run' CHECK (scope IN ('run','key')),
    mode            text NOT NULL CHECK (mode IN ('alert_only','enforce')),
    status          text NOT NULL CHECK (status IN ('flagged','open','resumed','killed','expired')),
    reason          text NOT NULL,
    evidence        jsonb NOT NULL DEFAULT '{}'::jsonb,
    snapshot        jsonb NOT NULL DEFAULT '{}'::jsonb,
    hit_count       integer NOT NULL DEFAULT 1,
    tripped_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    decided_by      text,
    decided_at      timestamptz
);
CREATE INDEX IF NOT EXISTS ix_breaker_trips_org
    ON breaker_trips (organization_id, status, tripped_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_breaker_trips_live
    ON breaker_trips (organization_id, virtual_key_id, run_id, rule, scope)
    WHERE status IN ('flagged','open','killed');

ALTER TABLE policy_audit_log DROP CONSTRAINT IF EXISTS policy_audit_log_kind_check;
ALTER TABLE policy_audit_log ADD CONSTRAINT policy_audit_log_kind_check
    CHECK (kind IN ('policy','budget','routing','breaker'));
