-- Standalone execution admission, separate from the existing platform API tables.
CREATE TABLE IF NOT EXISTS runtime_delegations (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
  principal_id TEXT NOT NULL REFERENCES identities(id),
  agent_id TEXT NOT NULL REFERENCES identities(id),
  connector_id TEXT NOT NULL, action TEXT NOT NULL,
  resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
  scopes TEXT NOT NULL, expires_at INTEGER NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS runtime_delegations_tenant ON runtime_delegations(tenant_id, agent_id);
CREATE TABLE IF NOT EXISTS runtime_executions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
  actor_id TEXT NOT NULL, key_id TEXT NOT NULL, delegation_id TEXT NOT NULL REFERENCES runtime_delegations(id),
  idem_key TEXT NOT NULL, request_hash TEXT NOT NULL, request_json TEXT NOT NULL,
  decision_json TEXT NOT NULL, policy_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('denied','awaiting_approval','approved','ready','dispatching','unverified','verified','rejected','invalidated')),
  grant_id TEXT, grant_exp INTEGER, grant_json TEXT,
  receipt_id TEXT, outcome_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,actor_id,idem_key)
);
CREATE TABLE IF NOT EXISTS runtime_approvals (
  execution_id TEXT NOT NULL REFERENCES runtime_executions(id),
  tenant_id TEXT NOT NULL, approver_id TEXT NOT NULL,
  key_id TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('approve','reject')),
  request_hash TEXT NOT NULL, policy_hash TEXT NOT NULL, proof_ref TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY(execution_id,approver_id)
);
CREATE TRIGGER IF NOT EXISTS runtime_approvals_no_update BEFORE UPDATE ON runtime_approvals
  BEGIN SELECT RAISE(ABORT,'approvals are append-only'); END;
CREATE TRIGGER IF NOT EXISTS runtime_approvals_no_delete BEFORE DELETE ON runtime_approvals
  BEGIN SELECT RAISE(ABORT,'approvals are append-only'); END;
