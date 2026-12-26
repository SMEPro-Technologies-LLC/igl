-- Additive standalone commercial control plane. No card data or payment secrets.
CREATE TABLE IF NOT EXISTS commercial_accounts (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id), customer_ref TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('active','suspended')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS commercial_provisions (
  request_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id), client_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS commercial_terms (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES commercial_accounts(tenant_id),
  plan_id TEXT NOT NULL, plan_json TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','active','reversed')),
  UNIQUE(tenant_id,start_at), CHECK(end_at>start_at)
);
CREATE INDEX IF NOT EXISTS commercial_terms_current ON commercial_terms(tenant_id,start_at,end_at,status);
CREATE TABLE IF NOT EXISTS commercial_invoices (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES commercial_accounts(tenant_id),
  term_id TEXT NOT NULL UNIQUE REFERENCES commercial_terms(id), amount_minor INTEGER NOT NULL CHECK(amount_minor>=0),
  currency TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','paid','reversed')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS commercial_billing_events (
  event_ref TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, invoice_id TEXT NOT NULL REFERENCES commercial_invoices(id),
  kind TEXT NOT NULL CHECK(kind IN ('paid','reversed')), request_hash TEXT NOT NULL, occurred_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS commercial_billing_no_update BEFORE UPDATE ON commercial_billing_events
BEGIN SELECT RAISE(ABORT, 'immutable billing event'); END;
CREATE TRIGGER IF NOT EXISTS commercial_billing_no_delete BEFORE DELETE ON commercial_billing_events
BEGIN SELECT RAISE(ABORT, 'immutable billing event'); END;
CREATE TABLE IF NOT EXISTS commercial_deployments (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES commercial_accounts(tenant_id),
  fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('registered','revoked')), created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS commercial_licenses (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES commercial_accounts(tenant_id),
  deployment_id TEXT NOT NULL, license_json TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS commercial_licenses_no_update BEFORE UPDATE ON commercial_licenses
BEGIN SELECT RAISE(ABORT, 'immutable issued license'); END;
CREATE TRIGGER IF NOT EXISTS commercial_licenses_no_delete BEFORE DELETE ON commercial_licenses
BEGIN SELECT RAISE(ABORT, 'immutable issued license'); END;
CREATE TABLE IF NOT EXISTS commercial_installation (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), tenant_id TEXT NOT NULL UNIQUE REFERENCES commercial_accounts(tenant_id),
  license_json TEXT NOT NULL, issued_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS commercial_admissions (
  execution_id TEXT PRIMARY KEY REFERENCES runtime_executions(id), tenant_id TEXT NOT NULL,
  period_key TEXT NOT NULL, admitted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS commercial_admissions_period ON commercial_admissions(tenant_id,period_key);
CREATE TRIGGER IF NOT EXISTS commercial_admissions_no_update BEFORE UPDATE ON commercial_admissions
BEGIN SELECT RAISE(ABORT, 'immutable admission'); END;
CREATE TRIGGER IF NOT EXISTS commercial_admissions_no_delete BEFORE DELETE ON commercial_admissions
BEGIN SELECT RAISE(ABORT, 'immutable admission'); END;

-- A checkout is reserved before contacting Finix. A lost response requires
-- explicit reconciliation instead of issuing another payable link on retry.
CREATE TABLE IF NOT EXISTS commercial_finix_checkouts (
  invoice_id TEXT PRIMARY KEY REFERENCES commercial_invoices(id),
  tenant_id TEXT NOT NULL REFERENCES commercial_accounts(tenant_id),
  merchant_id TEXT NOT NULL, application_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK(environment IN ('sandbox','live')),
  link_id TEXT UNIQUE, created_at INTEGER NOT NULL
);

-- One isolated storefront workspace per verified Access subject.
CREATE TABLE IF NOT EXISTS commercial_store (
  owner_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL UNIQUE REFERENCES commercial_accounts(tenant_id),
  person_id TEXT NOT NULL, client_id TEXT NOT NULL, service_id TEXT NOT NULL,
  plan_json TEXT NOT NULL, merchant TEXT NOT NULL, application TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('signup','creating','pending','active','canceled','review')),
  buyer TEXT, instrument TEXT, subscription_id TEXT UNIQUE, consent_at INTEGER, terms_url TEXT,
  anchor_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS commercial_store_cycles (
  transfer_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES commercial_store(tenant_id),
  cycle INTEGER NOT NULL, invoice_id TEXT NOT NULL UNIQUE REFERENCES commercial_invoices(id),
  UNIQUE(tenant_id,cycle)
);
