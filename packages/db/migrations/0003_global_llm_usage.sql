-- Up Migration
-- Cross-tenant aggregate helper for enforcing LLM_GLOBAL_DAILY_USD_CAP without bypassing RLS.

SET LOCAL ROLE sp_migrator;

CREATE POLICY migrator_sum_llm_usage ON llm_usage
  FOR SELECT
  TO sp_migrator
  USING (true);

CREATE OR REPLACE FUNCTION sp_get_global_daily_llm_cost(p_day date)
RETURNS numeric(10,4)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(SUM(est_cost_usd), 0)::numeric(10,4)
  FROM public.llm_usage
  WHERE day = p_day;
$$;

REVOKE ALL ON FUNCTION sp_get_global_daily_llm_cost(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sp_get_global_daily_llm_cost(date) TO sp_app;

RESET ROLE;
