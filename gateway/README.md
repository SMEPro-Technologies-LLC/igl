# Protected execution gateway (standalone)

This is an **extension**, not a replacement for `platform/api`. The standalone
server runs the existing 51-operation Worker handler against local SQLite, adds
these protected routes, reuses the existing authentication, policy evaluator,
signer, decisions, append-only audit and receipt format, and imports GovGate's
applicability resolver and subject-proofing adapter. No LLM makes the admission
decision. The hosted Worker does not expose these routes yet.

## Execution contract

All requests require tenant-bound `Authorization: Bearer <existing IGL key or
access token>` and `X-IGL-Tenant-Id`. The API rejects cross-tenant/deleted
identities and caller-supplied actors. Delegation administration requires
`igl.admin`, all execution operations require `igl.execute`. Issue distinct
credentials for the agent and each approver using the existing admin API.
A tenant administrator must explicitly create a delegation; verified human
proof is additionally required for the delegated principal and each approver.
This is an administrative delegation, **not** proof of subject consent; collect
and retain any required consent separately.

| Method and route | Purpose |
|---|---|
| POST /v1/delegations | Admin creates exact connector/action/resource scope and future expiry (max 90 days) |
| POST /v1/delegations/{id}/revoke | Admin revocation |
| POST /v1/executions | Reserve operation and idempotency key, evaluate applicability and tenant policy, record decision |
| GET /v1/executions/{id} | Agent, eligible approver or tenant administrator sees request, policy hash, status and receipt reference |
| POST /v1/executions/{id}/approve | Eligible independent person approves or rejects the exact request hash and policy fingerprint |
| POST /v1/executions/{id}/grant | Requestor obtains 60-second signed, one-use execution grant |
| POST /v1/executions/{id}/dispatch | Consume grant once, revalidate identity, delegation, policies, catalog, approval and expiry before issuing connector call |
| POST /v1/executions/{id}/verify | Owner or tenant administrator reconciles an unverified or abandoned dispatch without resending |
| GET /v1/audit/receipts/{receiptId} | Existing receipt retrieval; verify with trusted instance signing key |

Existing `POST /v1/authority/evaluate` and `/v1/policies/evaluate` remain
**hypothetical decision previews**, not execution grants. Existing agent/workflow
runs are reasoning workflows, not permission to bypass the gateway.
Use this API from IOS+, MCP tools or enterprise apps; do not give those
applications the enterprise destination credentials. The standalone-only
OpenAPI contract is available at `GET /v1/runtime/openapi.json`. General workflow tool
steps remain unsupported by the legacy platform handler.

### Example request

```json
{
  "delegationId": "<issued-delegation-id>",
  "connectorId": "reporting",
  "action": "production_report.submit",
  "resource": {"type":"production_report","id":"november-production-2026","version":"v3"},
  "parameters": {"period":"2026-11"}
}
```

Send `Idempotency-Key` on the initial POST. Same tenant, identity, key and
operation returns the existing execution; changed operation is rejected. A
different idempotency key is a **new** execution and still requires all checks.
An approved request is immutable. The approver obtains `requestHash` and
`policyHash` through GET and submits
`{"decision":"approve","requestHash":"...","policyHash":"..."}`.
The agent requests a grant with an empty object, then sends that exact returned
grant as `{"grant":{...}}` to dispatch. A receipt is not a grant.

Admission requires an explicit matching tenant policy, resolved non-stale
catalog, valid proof, delegation and installed connector. A denial, unknown
regime, missing proof, unfulfilled obligation, unrestricted escalation or
unresolved role approval blocks execution. Independent named and certified-role
quorums are supported. Obligations without handlers fail closed. GovGate `require_approval` also requires specifically installed
`regulatoryApprovers`. Caller input cannot supply regulatory classifications,
identity, policy facts, tool URLs or credentials. Changes to policy/catalog/
connector configuration/delegation invalidate prior approval via fingerprint.
The gateway records refusal, grant and dispatch events through the existing
audit chain. Approval and grant intents are recorded before state can permit
dispatch. A failure to record admission evidence prevents execution.

## Role-based approval and separation of duties

The existing Identity Graph remains the source of role membership. A tenant
administrator provisions a role identity (`type: "other"`, `schemaType:
"igl.runtime.role"`) and creates a **certified**, directed relationship of type
`igl.runtime.holds_role` from the member to that role. Proposed relationships,
expired or future effective windows, inactive identities and cross-tenant links
are excluded. The runtime derives actor role IDs from these same certified
relationships for policy conditions; it never trusts role IDs from a request.

A conditional policy can specify `approvals: [{roleId: "<role UUID>",
authorityType: "production_supervisor", count: 2}]`. The required number of
**distinct** active people must approve; an agent cannot count as an approver.
An individual cannot fill two separate approval requirements in the same
execution, even if they hold both roles. Identical named requirements merge;
identical role requirements take the largest count. Unresolvable requirements
are denied, approval expires after 24 hours, and credential revocation or a
relevant role membership change invalidates prior authority before dispatch.
An expired or otherwise invalidated approval requires a new operation request.
A rejection by any eligible reviewer is terminal for that request.

An active tenant administrator with both `igl.execute` and `igl.admin` may
inspect or verify an uncertain execution when the original agent is no longer
available. They cannot consume the agent's grant or submit the operation.
Verification requires the original connector manifest fingerprint; a changed
endpoint is not permitted to supply evidence for an earlier dispatch.

## Standalone MCP integration

The existing `POST /v1/mcp` transport exposes the seven existing identity tools
plus these four execution tools to a credential carrying `igl.execute`:

- `request_governed_execution`: register an immutable proposal with stable
  idempotency key; no destination action.
- `get_governed_execution`: check status and receipt reference.
- `dispatch_governed_execution`: explicitly request execution of an already
  approved operation. The adapter obtains and consumes a grant internally;
  neither the grant nor enterprise credentials are sent to the model.
- `verify_governed_execution`: verify an uncertain outcome without resending.

Approvals and delegation administration remain outside MCP. Each call uses
exactly the same authorization checks as REST. The hosted MCP server retains
its original seven tools. This is tested against the existing JSON-RPC transport,
not yet certified for Claude's remote connector directory or a specific IOS+
installation. Operator-configured TLS and authorized client credentials are
required. Tool annotations describe risk; the gateway enforces it.

## Connector contract

The trusted deployment operator installs a tenant-specific manifest entry:

```json
{
  "id":"reporting",
  "tenantId":"<existing-tenant-id>",
  "action":"production_report.submit",
  "resourceType":"production_report",
  "dimensions":{
    "data_classes":["production-data"],"action_types":["filing"],
    "subject_regions":["US-TX"],"org_regions":["US-TX"],
    "destination_regions":["US-TX"],"sectors":["energy"]
  },
  "parameters":{"period":{"type":"string","required":true,"maxLength":7}},
  "regulatoryApprovers":[],
  "submitUrl":"https://connector.example.invalid/submit",
  "verifyUrl":"https://connector.example.invalid/state",
  "credentialEnv":"REPORT_WRITE_CREDENTIAL",
  "verifyCredentialEnv":"REPORT_READ_CREDENTIAL"
}
```

This is an illustration, not a real regulatory endpoint or an authoritative
policy pack. Replace both endpoints and classifications with reviewed
organization-specific values. Use distinct narrowly scoped write and read
credentials; HTTPS only, redirects prohibited, bounded timeouts and response
sizes. Parameter schemas are strict primitive allow-lists, with optional
required, enum, maxLength, min and max. Reject unknown fields. Selected
connector must itself enforce resource version/preconditions and durable
destination idempotency by executionId, not merely trust the payload.

- POST receives `{executionId, tenantId, requestHash, operation}` and
  `Idempotency-Key: executionId`. Acknowledgment is
  `{executionId,accepted:true}`.
- Independent GET reads actual observed destination state by executionId and
  returns `{status:"applied",executionId,tenantId,requestHash,resource:{type,id,version},evidenceRef}`.
  An acknowledgment alone is insufficient. Nonmatching/unknown/read failure
  returns `unverified`. Never equate a transport failure with no side effect.
- Dispatch reserves before outbound transmission. A crash leaves
  `dispatching`; after 45 seconds use verification only. No automatic
  resending or implicit compensation. After unverified, verify again safely.

## Trust boundaries and scope

- Use a reviewed `custom-http` proofing provider satisfying GovGate's
  normalized response shape and fresh evidence; the ID-ME.AI proof adapter
  remains unverified and cannot be selected for registered standalone
  connectors. No proof means no dispatch.
- SQLite in WAL mode is a **single runtime instance** profile, not an HA or
  distributed database. Back it up using a SQLite-consistent backup, protect
  the data directory and signing key; do not share the volume across
  containers. Audit chains are tamper-evident, not administrator-proof.
- The runtime does not make an outside credential or network route vanish.
  Enterprise IAM/network deployment must make the protected gateway the only
  authorized write path. Restrict gateway egress to reviewed connector and
  proofing endpoints; prevent agents from holding independent write keys.
- Local signing keys are supported now. Managed KMS, external OIDC federation,
  proof-provider certification, distributed storage/queues, independent
  penetration tests, real WellReporter/TortGraph adapters and operational
  incident runbooks remain production rollout work.
- Receipt signatures establish recorded evidence integrity, not truthful
  source data or destination behavior. Pin trust to the configured signing key
  rather than trusting a public key embedded in a receipt alone.

## Destination-side enforcement and WellReporter synthetic reference

Set `requiresSignedInvocation: true` in an operator-installed connector manifest
to attach a destination-only Ed25519 authorization to each dispatch envelope.
It binds the exact operation hash, tenant, connector, action, policy
fingerprint, consumed grant, durable dispatch receipt, and a lifetime of at
most 15 seconds. This authorization is never returned to the agent. A
destination must independently pin the runtime signer ID and public key,
verify all claims and the operation hash, and enforce durable idempotency;
the bearer write credential alone is insufficient. Pinning must use trusted
deployment configuration, not a key supplied by the request. A manifest
change invalidates existing grants and approvals; migrate pending executions
with new evaluations. A destination that does not implement this contract
still depends on isolation of its connector credentials.

`wellreporter-sandbox.mjs` is a loopback-only synthetic destination.
It accepts only `production_report.submit` for preconfigured immutable report
versions and verifies operator, period, lease linkage, signed authorization,
and idempotency. Report fixture content is hashed and pinned in SQLite, so
a restart cannot silently redefine an existing version. A separate read credential can verify a persisted submission
by execution ID after restart. Repeated calls cannot create a second filing
for the same tenant/report/version; a different execution ID for an already
submitted version receives a conflict, not false success. Report correction
and replacement policies are intentionally not modeled. No real operator
credentials, WellReporter production API or regulator endpoints are used.
Run `node --test gateway/*.test.mjs` (Node 24) to exercise both the runtime
and synthetic destination contract. This is a reference adapter, not a
certified production integration or real filing client.

## Enterprise identity and governed context

For production protected connectors, set `IGL_OIDC_FILE` to a trusted issuer
configuration and `IGL_REQUIRE_OIDC=1`. Local IGL API keys remain available
for tenant bootstrap and administration; protected execution requires the
trusted external access token. Each issuer pins an audience, signing keys and
an exact subject/client binding to a previously issued IGL key and active
identity. Token scope intersects binding scope and the live local key scope.
No actor, tenant, role, caller-provided public key or discovery URL in a request
can establish authority. Supported key algorithms are RS256, ES256 and EdDSA;
the default accepted JWT type is `at+jwt`, with explicitly reviewed issuer
configuration required for other access-token conventions. Pin issuer keys
and rotate the public key configuration through the deployment operator.

For an installed connector, `"contextRetention":{"classification":"confidential","days":30}`
opts into a reference layer over existing signed receipts and verified
execution observations. It does not copy source documents or convert an
observation into a certified fact. Both `runtime.context.retain` and
`runtime.context.read` require explicit matching allow policies. Only the
original execution owner and credential may retrieve a reference, with
current delegation, policy, approval, proof, subject controls and expiry
rechecked. Unknown outcomes, administrator recovery of a revoked agent,
unconfigured retention and unapproved contexts do not enter reusable context.
The source receipt and observation hash remain linked. Expired pointers are
deleted; audit evidence is preserved under the tenant's separate retention
requirements. The original owner or delegated principal can remove the pointer
with DELETE. This interface is suitable for passing verified references to
the existing Knowledge Server/RAG Vault; it does not duplicate those systems
or authorize retrieval of external content.

The runtime installs `get_verified_execution_context` on the same MCP
transport. It also exposes `RuntimeClient` in `gateway/client.mjs` for IOS+
and ID-ME.AI application code. Pass a verified access-token callback and
tenant, then call `propose(operation, stableIdempotencyKey)`, `status(id)`,
`dispatchApproved(id)`, `verify(id)` and `context(id)`. Approval is handled
separately by a verified human. Never automatically retry dispatch on failure.
The client is an IGL-side integration interface, tested against the runtime,
not a claim that another repository was deployed or connected.

## Administration

Browse `/runtime/admin` on the self-hosted runtime; the page holds a
credential in memory only, sends it to same-origin APIs, and uses the existing
policy and identity endpoints for creation. It supports tenant administration,
sanitized connector and execution metadata, versioned policies, agent
registration, credential revocation and delegation management. Independent
reviewers use the approval queue to inspect exact operation and policy hashes
and approve or reject. It never grants or dispatches execution. Connector
manifests and signing trust remain deployment-operator controlled. The
existing hosted `platform/ops` portfolio console is unchanged.
