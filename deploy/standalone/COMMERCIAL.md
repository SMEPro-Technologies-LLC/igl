# Commercial Runtime

The customer journey is **choose a plan → sign in → connect → start**. SMEPro's
hosted product portal should front the commercial API. The Runtime console at
`/runtime/admin` is the operator control plane, not an unauthenticated checkout.

## Plans (proposed launch defaults, USD)

| Plan | Price | Deployment | Monthly protected admissions |
|---|---:|---|---:|
| Sandbox | Free | Isolated sandbox | 0 |
| Developer | $99/month | SMEPro hosted | 100,000 |
| Business | $499/month | SMEPro hosted | 1,000,000 |
| Enterprise Cloud | $30,000/year | Managed | 100,000 |
| Enterprise Private | $60,000/year | Customer hosted | 100,000 |
| OEM | Quote | Negotiated | Negotiated |

An admission is a consumed execution grant, not a model token or invoice line.
No automatic overage charge. Denied/preparation/approval requests are not
admissions; an admitted attempt may fail verification. Limits reset by UTC
calendar month. A subscription does not confer any policy or connector authority.

## Deploy

Follow the existing [standalone deployment instructions](README.md) first:
persistent signer/database, TLS, proofing, issuer and connector configuration,
bootstrap platform credential and backups. Existing deployments default to
`IGL_COMMERCIAL_MODE=off` and are unaffected. Managed mode blocks unentitled
protected dispatch, including preexisting tenants until explicitly adopted.

For a managed deployment, create a separate license issuer (never reuse the
receipt signer), keeping private key access restricted to the service/operator:

```sh
cd deploy/standalone
umask 077
openssl genpkey -algorithm ED25519 -out secrets/commercial-issuer.pem
openssl pkey -in secrets/commercial-issuer.pem -pubout -out config/commercial-issuer-public.pem
export IGL_LICENSE_ISSUER_ID=smepro-commercial-v1
docker compose -f compose.yml -f compose.commercial-managed.yml up -d --build
```

Mount secrets readable by the service user (UID 1000), not other users. For HA,
use `docker compose -f compose.postgres.yml -f compose.commercial-postgres.yml up -d --build`
with the existing PostgreSQL migration, writer, and shared signer configuration.
PostgreSQL schema version 3 adds invoice checkout records. Migrate from version 1 or 2 before serving.
Back up first; run the existing migration procedure before updating replicas.
SQLite adds the commercial schema on startup. Do not use SQLite with replicas.

### Provision and activate

In the existing admin console, connect as the platform tenant and choose
Commercial & licensing. Select the plan and organization in guided provisioning.
The operation returns the customer tenant ID, initial credential (once), and
invoice. Keep the credential in approved secret storage; rotate if lost.
A managed paid plan starts with an open invoice. An administrator switches to
the customer tenant ID to settle the invoice only after independent payment
reconciliation. Customer admins can view their own subscription, not change it.

The platform portal backend can use the same APIs; never expose platform
credentials to a browser. All calls require the existing bearer authentication
and tenant binding except the public catalog and separately authenticated relay.

| Method and path (prefix /v1/commercial) | Purpose |
|---|---|
| GET /plans | Public plan catalog |
| GET /accounts | Platform-only tenant list |
| GET /account | Tenant's entitlement, usage, invoices and licenses |
| POST /provision | Platform-tenant provisioning, Idempotency-Key required |
| POST /adopt | Enroll existing tenant, preserving identity and policies |
| POST /renew | Invoice next term or plan, no proration |
| POST /state | Suspend or reactivate |
| POST /invoices/:id/settle | Record exact verified external payment |
| POST /invoices/:id/reverse | Revoke paid term following reversal |
| POST /invoices/:id/void | Void unpaid invoice |
| POST /billing-events | Optional authenticated provider-neutral relay |
| POST /deployments | Register a paid private deployment |
| POST /deployments/:id/license | Issue signed license |
| POST /deployments/:id/revoke | Block future issuance |
| POST /license | Install renewed private license |

Example provision: `{"name":"Example Company","customerRef":"customer-123","planId":"business","jurisdiction":"US"}`.
Settle example: `{"eventRef":"processor-event-123","amountMinor":49900,"currency":"USD"}`.
Settlement is idempotent; amount/currency must exactly match the invoice.
The invoiced term begins when created (or at prior term end for renewal).
Suspension/reversal blocks new dispatch, not evidence retrieval. A grant issued
before suspension cannot independently bypass the entitlement recheck.

Optional relay: mount a dedicated >=32-character secret via
`IGL_BILLING_RELAY_SECRET_FILE`, set `IGL_BILLING_RELAY_ACTOR_ID` to an active
platform system identity, and use HTTPS. A trusted payment adapter must first
verify the provider event and map it to the correct invoice/tenant. Send JSON
`{tenantId,invoiceId,kind,eventRef,amountMinor,currency}`, kind paid/reversed,
with matching X-IGL-Tenant-ID, X-IGL-Billing-Timestamp (Unix seconds), and
X-IGL-Billing-Signature (hex HMAC-SHA256 of timestamp + newline + exact raw body).
Five-minute freshness window, unique event reference. Do not use this to
simulate payment in production. The relay is separate from the Finix sandbox integration below.

## Finix test checkout

The standalone service reuses the existing Ops Finix client and ID-ME.AI
catalog. New Developer and Business terms use the catalog amounts and monthly
allowances (term version 2). Existing term snapshots are unchanged. Enterprise
contracts, automatic overage charges and recurring card collection are excluded.

Use a dedicated sandbox database, credentials and test merchant. Set the following
on an isolated standalone sandbox, never on the production Compose profile.

```sh
export IGL_ENV=sandbox IGL_COMMERCIAL_MODE=managed
export IGL_FINIX_CHECKOUT=sandbox FINIX_ENV=sandbox
export FINIX_USERNAME_FILE=/run/secrets/finix-username
export FINIX_PASSWORD_FILE=/run/secrets/finix-password
export FINIX_MERCHANT_ID='<Finix sandbox merchant ID>'
export FINIX_APPLICATION_ID='<Finix sandbox application ID>'
export FINIX_TERMS_URL='<approved HTTPS terms URL>'
export FINIX_CHECKOUT_ORIGIN='<exact HTTPS origin of the merchant’s sandbox payment links>'
```

Use the existing bootstrap and provisioning procedures, then open the invoice
in Commercial & licensing. Select **Start Finix test checkout** and open the
hosted payment link. After returning to the console it checks payment. Use
**Check payment** again if the provider is still processing it.

For portal integrations, POST an empty JSON object to
`/v1/commercial/invoices/{invoiceId}/finix/checkout` with tenant-admin
authentication. Open the returned checkoutUrl in a new tab. POST an empty
object to the corresponding `/finix/verify` endpoint on return. A 202 means
pending. Only the server can confirm the payment, using the invoice, link,
attempt, matching successful debit and reversals from Finix. Duplicate
verification does not reapply the same payment. There is no background poller.
The existing payment ledger governs later reversals through a reconciled
operator action or separately verified relay. A lost create response, expired
link, partial refund or ambiguous record needs operator reconciliation in
Finix before issuing a replacement invoice. Never void or settle an open
checkout manually without first reconciling and disabling any active link.

Checkout defaults to off. Live mode and sandbox checkout on production are
rejected. Test doubles cover provider behavior in CI. Before any live rollout,
validate with the actual Finix sandbox account, including field names, API
permissions, approved terms, link origin and a real sandbox test-card payment.
This integration takes one payment per invoice and never creates a recurring
charge. Card entry remains on Finix. No provider credentials belong in Git.

## Customer-hosted license

Deploy the same runtime with customer-managed signer and the issuer's PUBLIC
key only. Assign a unique deployment ID. Copy the public key to
`config/commercial-issuer-public.pem`; configure issuer ID and deployment ID,
then run:

```sh
docker compose -f compose.yml -f compose.commercial-private.yml up -d --build
```

Read deploymentFingerprint from /v1/runtime/capabilities. In the SMEPro managed
control plane, settle an enterprise-private term, register deploymentId and
fingerprint, issue license. On the local customer's bootstrap platform tenant
use /provision with `{name,jurisdiction,license}` or the guided console's
private enrollment option. The licensed profile permits one installation
tenant; entitlement is bound to the exact deployment and runtime signer.
Renew at /license before expiry (at most 30 days; never beyond paid term).
Revocation prevents future issuance; offline customers retain a previously
issued valid license until expiry. Operator-controlled installations are not
tamper-proof DRM. The private profile is single-instance SQLite; HA private
deployments require separate infrastructure configuration and operational
validation.

The portal must authorize signup, verify email/SSO and ownership, securely
broker credentials, use the approved live Finix integration, and call provisioning.
Do not allow anonymous public requests to activate paid terms or administer
the Runtime. Enterprise cloud orchestration and live integrations are separate
deployment work; these Compose profiles do not create external cloud accounts.

## ID-ME.AI recurring checkout in the sandbox

Use a separate Cloudflare Pages **preview** of platform/site. Protect /api/store with a dedicated Cloudflare Access application for test users. Set IGL_STORE_RUNTIME_ORIGIN in the preview to the sandbox HTTPS origin. The runtime verifies the signed Access assertion and creates one workspace per issuer and subject. The free console and enterprise sales form stay on the existing site.

1. Configure the values required by compose.store-sandbox.yml. This acceptance profile pins IGL_STORE_TEST_MODE to one-cycle and requires IGL_STORE_TEST_EMAIL to match the verified tester. It allows a single workspace on a dedicated persistent volume. Preserve that volume across restarts and never redeploy with a fresh volume to retry an uncertain payment. Use the sandbox application and merchant, approved HTTPS terms, dedicated Access audience and team domain, plus mounted sandbox secrets readable by the container user. Keep the signing key persistent. Use an isolated database and signer.
2. Route only POST /v1/store and POST /v1/store/finix through a trusted TLS proxy to 127.0.0.1:8802. Strip cookies, preserve the Access assertion on the store route and rate-limit requests. Preserve the raw webhook body and Finix-Signature header. Register the latter endpoint for sandbox transfer created and updated events including reversals. Store its signing key in the webhook mount. Never send dashboard credentials to Pages.
3. From deploy/standalone run `docker compose -f compose.store-sandbox.yml up -d --build`. The normal production profile keeps storefront checkout off. The optional one-time checkout origin is unnecessary here.
4. Open /store on the preview. Select Developer, sign in as the designated tester, enter a workspace name and confirm USD 99 for one month with no renewal. Stop before submitting if the displayed terms differ. Use only Finix test data in the hosted fields. Check the Finix dashboard for exactly one matching monthly subscription and successful debit. Confirm My account becomes active, then open the workspace and confirm a signed identity receipt appears. Replay the notification and verify the paid-through date is unchanged. Confirm Finix reports total_billing_intervals equal to 1. Preserve the debit for review. Use the synthetic suite for cancellation, later renewals and reversals. The general recurring integration remains available outside this dedicated test profile.

Finix schedules all charges. A successful debit confirmed through the provider API creates one paid term per UTC billing period. Failed and missing payments cannot extend access. Cancellation preserves existing paid time. A matching full reversal revokes its term. Partial refunds, duplicate debits, missed deliveries or an uncertain create response require review in Finix. Redeliver missing events after restoring service. For a stuck creating/review record, reconcile by the customer tenant tag and instrument before any new subscription. Never blindly retry a subscription POST.

This sandbox exposes a governed identity check with a receipt. Customer API credential issuance, production rollout, plan changes after payment and enterprise deployment remain separate. CI uses simulated Access and Finix responses with real runtime storage and receipt signing. Run `node --test gateway/storefront.test.mjs` for the local test.
