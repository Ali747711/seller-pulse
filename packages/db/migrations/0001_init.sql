-- Up Migration
-- Forward-only initial schema for Seller Pulse MVP (SPEC.md section 5.2 & 8.5).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sp_migrator') THEN
    CREATE ROLE sp_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD 'postgres';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sp_app') THEN
    CREATE ROLE sp_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD 'postgres';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cloudsqlsuperuser') THEN
    EXECUTE 'REVOKE cloudsqlsuperuser FROM sp_app';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sp_app' AND rolbypassrls) THEN
    EXECUTE 'ALTER ROLE sp_app NOBYPASSRLS';
  END IF;
END
$$;

GRANT USAGE, CREATE ON SCHEMA public TO sp_migrator;

-- Create all tables and functions owned by sp_migrator so sp_app is never the table owner.
SET LOCAL ROLE sp_migrator;

CREATE TABLE tenants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name      text NOT NULL,
  status            text NOT NULL DEFAULT 'pilot'
                    CHECK (status IN ('pilot', 'active', 'paused', 'closed')),
  plan              text NOT NULL DEFAULT 'pilot',
  digest_hour_kst   smallint NOT NULL DEFAULT 8 CHECK (digest_hour_kst BETWEEN 0 AND 23),
  store_profile     jsonb NOT NULL DEFAULT '{}'::jsonb,
  llm_enabled       boolean NOT NULL DEFAULT false,
  llm_daily_usd_cap numeric(8,2) NOT NULL DEFAULT 2.00,
  dpa_signed_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  closed_at         timestamptz
);

CREATE TABLE tenant_users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  email           text NOT NULL,
  phone_e164      text,
  role            text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'staff')),
  kakao_opt_in_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

CREATE TABLE channel_accounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  platform           text NOT NULL CHECK (platform IN ('naver', 'coupang')),
  auth_mode          text NOT NULL CHECK (auth_mode IN ('naver_self', 'naver_solution', 'coupang_hmac')),
  external_seller_id text NOT NULL,
  reply_by           text,
  secret_ref         text NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'active', 'auth_failed', 'expired', 'disabled')),
  key_expires_at     timestamptz,
  last_ok_sync_at    timestamptz,
  order_cursor       timestamptz,
  inquiry_cursor     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, platform, external_seller_id)
);

CREATE TABLE orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  channel_account_id uuid NOT NULL REFERENCES channel_accounts(id),
  platform_order_id  text NOT NULL,
  platform_line_id   text NOT NULL,
  status             text NOT NULL,
  status_group       text NOT NULL CHECK (status_group IN
                     ('paid', 'preparing', 'shipped', 'delivered', 'cancel', 'return', 'exchange', 'other')),
  product_name       text,
  quantity           integer,
  amount_krw         bigint,
  ordered_at         timestamptz,
  status_changed_at  timestamptz,
  tracking_company   text,
  tracking_no        text,
  synced_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_account_id, platform_line_id)
);
CREATE INDEX orders_tenant_changed ON orders (tenant_id, status_changed_at DESC);

CREATE TABLE inquiries (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  channel_account_id   uuid NOT NULL REFERENCES channel_accounts(id),
  kind                 text NOT NULL CHECK (kind IN
                       ('naver_product_qna', 'naver_customer_inquiry', 'coupang_product_inquiry', 'coupang_callcenter')),
  platform_inquiry_id  text NOT NULL,
  platform_order_id    text,
  product_name         text,
  body_text            text NOT NULL,
  asked_at             timestamptz NOT NULL,
  answered_on_platform boolean NOT NULL DEFAULT false,
  state                text NOT NULL DEFAULT 'new' CHECK (state IN
                       ('new', 'drafting', 'draft_failed', 'awaiting_approval', 'approved', 'sending',
                        'sent', 'rejected', 'answered_elsewhere', 'expired', 'send_failed')),
  due_at               timestamptz,
  first_seen_at        timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_account_id, kind, platform_inquiry_id)
);
CREATE INDEX inquiries_tenant_state ON inquiries (tenant_id, state, asked_at);

CREATE TABLE drafts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  inquiry_id     uuid NOT NULL REFERENCES inquiries(id),
  version        integer NOT NULL,
  model          text NOT NULL,
  prompt_version text NOT NULL,
  draft_text     text NOT NULL,
  risk_flags     text[] NOT NULL DEFAULT '{}',
  tokens_in      integer,
  tokens_out     integer,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (inquiry_id, version)
);

CREATE TABLE approvals (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  draft_id   uuid NOT NULL REFERENCES drafts(id),
  token_hash bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  decision   text CHECK (decision IN ('approved', 'edited_approved', 'rejected')),
  final_text text,
  decided_by uuid REFERENCES tenant_users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (token_hash)
);

CREATE TABLE sent_replies (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  inquiry_id      uuid NOT NULL REFERENCES inquiries(id) UNIQUE,
  approval_id     uuid NOT NULL REFERENCES approvals(id),
  sent_text       text NOT NULL,
  platform_status integer,
  platform_code   text,
  sent_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sync_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  channel_account_id uuid NOT NULL REFERENCES channel_accounts(id),
  job                text NOT NULL,
  started_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz,
  status             text NOT NULL CHECK (status IN ('running', 'ok', 'partial', 'failed')),
  counts             jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code         text,
  error_detail       text
);

CREATE TABLE digests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  digest_date  date NOT NULL,
  metrics      jsonb NOT NULL,
  summary_text text,
  sent_at      timestamptz,
  UNIQUE (tenant_id, digest_date)
);

CREATE TABLE notification_log (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  template_code   text NOT NULL,
  provider        text NOT NULL DEFAULT 'solapi',
  provider_msg_id text,
  status          text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE llm_usage (
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  day          date NOT NULL,
  model        text NOT NULL,
  calls        integer NOT NULL DEFAULT 0,
  tokens_in    bigint NOT NULL DEFAULT 0,
  tokens_out   bigint NOT NULL DEFAULT 0,
  est_cost_usd numeric(10,4) NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, model)
);

CREATE TABLE consents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid REFERENCES tenant_users(id),
  doc_type    text NOT NULL CHECK (doc_type IN ('terms', 'dpa', 'overseas_processing', 'kakao_notice')),
  doc_version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  ip          inet,
  user_agent  text
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid,
  actor_type  text NOT NULL CHECK (actor_type IN ('owner', 'staff', 'operator', 'system')),
  actor_id    text,
  action      text NOT NULL,
  object_type text,
  object_id   text,
  ip          inet,
  at          timestamptz NOT NULL DEFAULT now()
);

GRANT USAGE ON SCHEMA public TO sp_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  tenants,
  tenant_users,
  channel_accounts,
  orders,
  inquiries,
  drafts,
  approvals,
  sent_replies,
  sync_runs,
  digests,
  notification_log,
  llm_usage,
  consents
TO sp_app;

-- audit_log is append-only for sp_app.
GRANT SELECT, INSERT ON TABLE audit_log TO sp_app;
GRANT USAGE, SELECT ON SEQUENCE audit_log_id_seq TO sp_app;

-- Cross-tenant fan-out helper returning only id and status (SPEC.md section 4.1 rule 6).
CREATE OR REPLACE FUNCTION sp_list_active_tenants()
RETURNS TABLE (id uuid, status text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT id, status
  FROM public.tenants
  WHERE status IN ('pilot', 'active')
  ORDER BY created_at ASC;
$$;

REVOKE ALL ON FUNCTION sp_list_active_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sp_list_active_tenants() TO sp_app;

RESET ROLE;
