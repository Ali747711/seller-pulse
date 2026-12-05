-- Up Migration
-- Cross-tenant token hash lookup helper for unauthenticated /a/:token requests (SPEC.md section 6.3 & 8.3).

SET LOCAL ROLE sp_migrator;

CREATE POLICY migrator_lookup_approval ON approvals
  FOR SELECT
  TO sp_migrator
  USING (true);

CREATE OR REPLACE FUNCTION sp_lookup_approval_by_token_hash(p_token_hash bytea)
RETURNS TABLE (
  id         uuid,
  tenant_id  uuid,
  draft_id   uuid,
  token_hash bytea,
  expires_at timestamptz,
  decision   text,
  decided_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT a.id, a.tenant_id, a.draft_id, a.token_hash, a.expires_at, a.decision, a.decided_at
  FROM public.approvals AS a
  WHERE a.token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION sp_lookup_approval_by_token_hash(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sp_lookup_approval_by_token_hash(bytea) TO sp_app;

RESET ROLE;
