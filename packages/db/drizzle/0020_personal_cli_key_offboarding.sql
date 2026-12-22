-- Personal CLI credentials belong to an employee. Revoke them before the
-- users foreign key sets owner_user_id to NULL; preserve request history.
CREATE INDEX IF NOT EXISTS ix_vk_personal_owner ON virtual_keys (organization_id, owner_user_id)
    WHERE metadata->>'purpose' = 'cli' AND status = 'active';

CREATE OR REPLACE FUNCTION revoke_personal_cli_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE virtual_keys
       SET status = 'revoked', revoked_at = now()
     WHERE organization_id = OLD.organization_id AND owner_user_id = OLD.id
       AND metadata->>'purpose' = 'cli' AND status = 'active';
    RETURN OLD;
END;
$$;

CREATE TRIGGER users_revoke_personal_cli_keys
    BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION revoke_personal_cli_keys();
