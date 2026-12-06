-- Up Migration
-- Magic-link login tokens with forced RLS and scoped SECURITY DEFINER lookups (BUILD-PLAN.md auth/).

SET LOCAL ROLE sp_migrator;

CREATE TABLE login_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL REFERENCES tenant_users(id),
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE login_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE login_tokens FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON login_tokens
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY migrator_lookup_login ON login_tokens
  FOR SELECT
  TO sp_migrator
  USING (true);

CREATE POLICY migrator_lookup_tenant_users ON tenant_users
  FOR SELECT
  TO sp_migrator
  USING (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON login_tokens TO sp_app;

CREATE OR REPLACE FUNCTION sp_lookup_user_for_login(p_email text)
RETURNS TABLE (
  tenant_id    uuid,
  user_id      uuid,
  role         text,
  display_name text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT t.id AS tenant_id, u.id AS user_id, u.role, t.display_name
  FROM public.tenant_users AS u
  JOIN public.tenants AS t ON t.id = u.tenant_id
  WHERE lower(u.email) = lower(p_email)
    AND t.status IN ('pilot', 'active')
  ORDER BY CASE WHEN u.role = 'owner' THEN 0 ELSE 1 END, u.created_at ASC
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION sp_lookup_login_token_hash(p_token_hash bytea)
RETURNS TABLE (
  id         uuid,
  tenant_id  uuid,
  user_id    uuid,
  role       text,
  token_hash bytea,
  expires_at timestamptz,
  used_at    timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT l.id, l.tenant_id, l.user_id, u.role, l.token_hash, l.expires_at, l.used_at
  FROM public.login_tokens AS l
  JOIN public.tenant_users AS u ON u.id = l.user_id
  WHERE l.token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION sp_lookup_user_for_login(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sp_lookup_user_for_login(text) TO sp_app;

REVOKE ALL ON FUNCTION sp_lookup_login_token_hash(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sp_lookup_login_token_hash(bytea) TO sp_app;

RESET ROLE;
