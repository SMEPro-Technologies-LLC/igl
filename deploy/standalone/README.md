# Independently deployable IGL Runtime

This distribution uses Node 24 and its SQLite driver, with no new npm runtime
dependencies. It mounts the existing platform API service and schema plus
protected execution gateway in a customer-controlled process. It does not
replace the IGL language, provisioning service, hosted Cloudflare API, or IOS+.

## Local sandbox (no cloud dependency)

From repository root:
```sh
IGL_ENV=sandbox IGL_DATABASE=./data/igl.sqlite node deploy/standalone/server.mjs
curl http://127.0.0.1:8801/v1/health
node --test gateway/*.test.mjs
```
The existing /sandbox/signup starts a local tenant and existing API operations
work against the local database. This is development-only; absence of an
installed connector/catalog/proof provider means no protected execution.

## Customer-hosted single-instance deployment

From `deploy/standalone`, initialize protected secret files as the operator.
The service requires a persistent Ed25519 signing key, >=32 character
bootstrap secret and reviewed subject-proofing configuration. For example:

```sh
umask 077
mkdir -p secrets
openssl genpkey -algorithm ED25519 -out secrets/signing-key.pem
openssl rand -hex 32 > secrets/bootstrap-token
cp connector-secrets.env.example connector-secrets.env
```

Make the mounted secret files readable by the non-root container service user
(uid 1000); not by other local users. Supply PROOFING_URL/PROOFING_TOKEN in a
protected deployment environment; configure actual connector credentials in
connector-secrets.env. Do NOT put credentials in catalog/connector JSON or
source control. HTTPS proof provider, scoped connector credentials, reviewed
catalog entries, and egress restrictions are required before enabling real
operations. Empty connector and catalog fixtures deny execution.

```sh
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:8801/v1/health
```

The service is published only to loopback. Provide a trusted TLS reverse proxy
for remote clients, protect its admin routes, and preserve the data volume.
The container binds privately to its container network, not directly to a
public ingress. Never expose plaintext runtime traffic publicly. Perform
the existing /admin/bootstrap locally using the secret header, then use the
returned platform credential to provision tenants. Do not print credentials
to logs. Register person/agent identities and tenant-bound keys using the
existing APIs, configure versioned policies/connector manifest/catalog, and
restart the runtime to load connector changes. See [Gateway](../../gateway/README.md)
for exact operations and boundaries. Catalog is re-read on admission.

## Operations

- One container/one writable database; no multi-replica deployment on SQLite.
- Backup with SQLite backup tooling, including consistent state under WAL.
  Keep signing secrets independent from backups. Validate restore before use.
- Graceful shutdown drains background platform tasks. No side-effect retries
  are attempted after an uncertain dispatch; verify via the gateway.
- Hosted workflow background jobs are inherited and are not a durable job
  queue. Existing Cloudflare deployment remains unchanged.
- The original `Dockerfile.provision` is available for optional numerical
  graph provisioning; this profile does not download model weights.
- Existing intelligence API may require its configured Anthropic provider;
  the deterministic gateway and local tests do not require a model.
- Production security acceptance requires reviewed provider/connector
  integrations, deployment-specific network/credential isolation, backups,
  load tests and independent security review. Container base is Node 24
  Alpine; pin a reviewed digest in the enterprise release pipeline.

## Production issuer binding and connector isolation

Production with an empty connector manifest starts in administration-only
mode. Before enabling any production protected connector, configure a real
reviewed HTTPS proofing provider, set IGL_REQUIRE_OIDC=1 and set IGL_OIDC_FILE
to an operator-installed JSON file (for Compose use /config/oidc.json).
Each issuer entry has this shape (replace every placeholder; keys are public
JWKS entries, not private keys):

```json
{"issuers":[{"issuer":"https://issuer.example.invalid","audience":"igl-runtime",
  "keys":[{"kid":"issuer-key-id","alg":"RS256","kty":"RSA","n":"<public-modulus>","e":"AQAB"}],
  "bindings":[{"subject":"<token-sub>","clientId":"<token-client-id>",
    "tenantId":"<local-tenant>","keyId":"<local-clientId>","identityId":"<local-identity>",
    "kind":"workload","scopes":["igl.read","igl.execute"]}],
  "maxLifetimeSeconds":900}]}
```

Person bindings use kind person; workload bindings must map to system or agent
identities. The operator can configure clientClaim (client_id, azp or appid),
scopeClaim (scope, scp or roles), and reviewed tokenType (at+jwt or JWT).
This validates access JWTs, not ID tokens or an authorization-code login
flow; issuer key refresh is operator-managed. Provider-side token revocation
is bounded by token lifetime unless the local binding/key is revoked or
removed first. Native local tokens identify the standalone issuer rather
than asserting that the hosted id-me.ai service issued them.

Production connector manifests must set requiresSignedInvocation=true.
Install only destinations that independently enforce the signed claims, exact
resource and operation hash, idempotency and pinned signer. Credential
references may resolve either an environment variable or the corresponding
_NAME_FILE variable (e.g. REPORT_WRITE_CREDENTIAL_FILE), not both.
The network administrator must restrict agent access to enterprise systems,
deny direct write credentials, and restrict runtime egress to approved
destinations, identity/proof, and Vault. Compose ports bind loopback; Compose
alone is not the enterprise egress firewall. Proofing token can be mounted
with PROOFING_TOKEN_FILE. Never install real credentials in test fixtures.

## Managed signing and rotation

Local deployment uses existing Ed25519 signing. To keep private keys out of
the runtime, set IGL_SIGNER_MODE=vault, VAULT_ADDR (HTTPS), VAULT_TOKEN_FILE,
IGL_VAULT_KEY_NAME, IGL_VAULT_KEY_VERSION, IGL_VAULT_PUBLIC_KEY_FILE (base64
DER SPKI public key), and unique SIGNER_ID. Optionally set
IGL_VAULT_TRANSIT_MOUNT and VAULT_NAMESPACE. Do not mount SIGNING_KEY_FILE or
set SIGNING_KEY_PEM in Vault mode. Provide the same bootstrap secret; the
Vault policy should grant only sign on the exact Transit key. The server
checks a startup signature with the pinned public key and verifies every
returned signature locally. No local-key fallback. Configure Vault Agent or
a workload-authenticated token projection outside the runtime.
The Vault signing contract is tested with a simulated Transit endpoint;
customer Vault connection and policy validation remain deployment tasks.
For Compose Vault deployments, use an operator-specific Compose override
or container orchestrator to remove the local key mount/environment and
mount the Vault token/public key files instead.

Rotate by provisioning a new signer version and unique SIGNER_ID, updating
destination pinned keys through a trusted channel, and restarting with
IGL_ALLOW_SIGNER_ROTATION=1 once. Remove that flag after success. Old
signer IDs cannot be reused, old grants/native tokens stop verifying, and
historical public keys remain available at /v1/runtime/trust for receipt
verification. Trust the registry only after authenticating it through a
trusted deployment channel; a receipt's self-declared key is not a trust
anchor. External backup retention and key custody are separate concerns.

## Operability and recovery

- GET /v1/runtime/ready: local database and current signer registry readiness.
  External proof, destination, and Vault availability must be monitored by
  deployment-specific checks; the probe does not initiate protected actions.
- Tenant admin GET /v1/runtime/admin exposes per-status execution counts and
  sanitized recent records. The local console is /runtime/admin.
- Use the existing audit chain and receipts for evidence; no payloads or
  credentials are sent to the public readiness endpoint.
- The exclusive writer lock permits only one active runtime on a local
  filesystem with sound SQLite file locks. It releases on crash. Standby
  restart on that filesystem is supported; do not use NFS/object storage or
  claim multi-replica/active-active support. PostgreSQL/HA is a separate
  migration requiring a transactional adapter and concurrency validation.
- `node deploy/standalone/maintenance.mjs backup /data/igl.sqlite /secure/backup.sqlite`
  uses SQLite online backup, checks integrity, creates a SHA-256 manifest and
  does not overwrite files. `node deploy/standalone/maintenance.mjs restore /secure/backup.sqlite /new/igl.sqlite`
  validates the checksum and restores to a new location. The checksum is not
  an authenticity proof. Encrypt and protect backup and signing materials;
  test restore, failover, recovery and externally verify uncertain operations.
- CI runs two existing root Node versions, platform contract, standalone
  integration suites, Docker image build and a production-profile Compose
  bootstrap/tenant/restart/persistence smoke under an isolated project. The
  smoke script destroys only its unique test project volume.

Container builds use an allowlisted Docker context so local secret files and
database snapshots are not sent to the build. Customer credential isolation,
network enforcement, external service configuration and sustained load,
disaster-recovery and security testing still require target infrastructure.
