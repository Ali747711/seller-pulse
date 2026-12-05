-- Up Migration
-- Day 10: onboarding magic-link tokens (with forced RLS) and nullable purged body/draft/sent text (SPEC.md 6.1 & 8.7).

SET LOCAL ROLE sp_migrator;

ALTER TABLE inquiries ALTER COLUMN body_text DROP NOT NULL;
ALTER TABLE drafts ALTER COLUMN draft_text DROP NOT NULL;
ALTER TABLE sent_replies ALTER COLUMN sent_text DROP NOT NULL;

CREATE TABLE onboarding_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid REFERENCES tenant_users(id),
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE onboarding_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE onboarding_tokens FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON onboarding_tokens
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY migrator_lookup_onboarding ON onboarding_tokens
  FOR SELECT
  TO sp_migrator
  USING (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON onboarding_tokens TO sp_app;

CREATE OR REPLACE FUNCTION sp_lookup_onboarding_token_hash(p_token_hash bytea)
RETURNS TABLE (
  id         uuid,
  tenant_id  uuid,
  user_id    uuid,
  token_hash bytea,
  expires_at timestamptz,
  used_at    timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.id, o.tenant_id, o.user_id, o.token_hash, o.expires_at, o.used_at
  FROM public.onboarding_tokens AS o
  WHERE o.token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION sp_lookup_onboarding_token_hash(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sp_lookup_onboarding_token_hash(bytea) TO sp_app;

RESET ROLE;
