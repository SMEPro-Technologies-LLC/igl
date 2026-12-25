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
node --test gateway/runtime.test.mjs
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
