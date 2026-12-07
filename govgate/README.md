# GovGate Connector

GovGate verifies agent identity and delegation, resolves the regulators that apply to an action from a versioned catalog, and returns `allow`, `deny`, or `escalate` before a caller proceeds. It exposes these checks as MCP tools over stdio. It does not itself execute web-tool actions: configure the MCP client or tool wrapper to proceed only when `evaluate_action` returns `allow`.

The catalog is read again for each request. Nothing about regulators or jurisdictions is hard-coded. Stale or uncertain entries and missing action dimensions force escalation; writes, sends, spending, or filings with no matching regime are denied and return `escalation_target: "compliance"`. Approval-required decisions also return that target. The connector signals the route but does not create a compliance task (**TODO**: wire a named-human approval workflow). Conflicting effects resolve to the strictest (`deny` > `require_approval` > `allow`). Tool output is never used as policy.

## Requirements and setup

Node.js 18 or newer; no npm install is needed. Keep `manifest.json` and `server.js` together.

1. Create a `catalog.json` using the format below, or configure a reviewed remote catalog.
2. Configure an identity provider and a human subject proofing provider. See **Provider setup**.
3. Add the server to your MCP client as a stdio server with command `node` and argument `server.js`, using this directory as its working directory.
4. Start with `GOVGATE_MODE=observe`, compare decisions with Compliance, close catalog gaps, then use `GOVGATE_MODE=enforce`.

In `enforce` mode the `decision` is the gate result. In `observe` mode the connector returns `decision: "observe"` and puts the result it would have enforced in `would_have_decided`; observe mode is for controlled comparison only, not production enforcement.

## Catalog format

```json
{
  "version": "2025-01-01",
  "entries": [
    {
      "id": "example-regime",
      "regulator": "TODO",
      "jurisdiction": "TODO",
      "instrument": "TODO",
      "version": "TODO",
      "owner": "compliance@yourcompany.example",
      "reviewed_on": "2025-01-01",
      "triggers": {
        "data_classes": ["health"],
        "action_types": ["share", "transfer"],
        "subject_regions": ["*"],
        "org_regions": ["*"],
        "destination_regions": ["*"],
        "sectors": ["*"]
      },
      "policy": {
        "effect": "require_approval",
        "min_assurance": 2,
        "required_scopes": ["records:share"]
      },
      "policy_pack": "TODO"
    }
  ]
}
```

Each trigger dimension must be present in an action and in a matching catalog entry; `*` means any value. Every matching policy must declare one or more `required_scopes`; otherwise the result escalates. Effects are `allow`, `require_approval`, and `deny`. Entries older than `CATALOG_MAX_AGE_DAYS` (default `180`) are stale and force escalation. Compliance or counsel should own and review catalog entries, not engineering alone.

## Provider setup

### Agent identity and delegation

For an RFC 7662 identity provider, set `IDENTITY_PROVIDER=rfc7662` and `IDP_INTROSPECT_URL`. The connector sends the access token to that endpoint as form-encoded `token`; if either client credential is set, both `IDP_CLIENT_ID` and `IDP_CLIENT_SECRET` are required and sent as HTTP Basic authentication.

An active response must include `sub` for the principal, `act.sub` for the delegated agent, `scope` (or `scopes`), and a future `exp`. Missing or invalid claims fail verification. The token must represent delegation through the RFC 8693 `act` claim; a plain user token is not sufficient.

For id-me.ai, set `IDENTITY_PROVIDER=id-me.ai`, `IDME_IDENTITY_ENDPOINT`, and `IDME_API_TOKEN`. **TODO:** The id-me.ai token verification endpoint, authentication requirements, response claims, token scopes and expiry, delegation semantics, and revocation latency must be confirmed from its provider documentation before enabling this adapter. It currently expects a JSON request `{ "token": "..." }` and the normalized response shape:

```json
{
  "verified": true,
  "agent_id": "agent-id",
  "principal": "human-id",
  "scopes": ["records:read"],
  "expires_at": "2025-01-01T00:00:00Z"
}
```

Until that contract is confirmed and tested, the id-me.ai adapter must not be treated as production-ready. Never put live tokens in the catalog or audit log.

### Human subject proofing

Set `PROOFING_PROVIDER=id-me.ai` with `IDME_PROOFING_ENDPOINT` and `IDME_API_TOKEN`, or use `PROOFING_PROVIDER=custom-http` with `PROOFING_URL` and `PROOFING_TOKEN`. Both adapters currently expect a JSON request `{ "subject_id": "..." }` and a JSON response with `verified: true`, the same `subject_id`, `level` from `0` to `3`, `verified_at`, and `evidence_ref`.

**TODO:** Confirm the provider's proofing-level definitions, verification freshness, evidence reference semantics, endpoint authentication, and response format. The model cannot supply or override the subject assurance level. Without a verified response, the action escalates.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `IDENTITY_PROVIDER` | No | `rfc7662` (default) or `id-me.ai`. |
| `IDP_INTROSPECT_URL` | RFC 7662 | Token introspection endpoint; obtain it from your IdP documentation. |
| `IDP_CLIENT_ID`, `IDP_CLIENT_SECRET` | Usually | RFC 7662 client credentials; provide both or neither. |
| `IDME_IDENTITY_ENDPOINT`, `IDME_API_TOKEN` | id-me.ai | Identity adapter endpoint and API credential; endpoint contract is TODO. |
| `PROOFING_PROVIDER` | Yes to allow | `id-me.ai` or `custom-http`; unset means proofing is unavailable and actions escalate. |
| `IDME_PROOFING_ENDPOINT` | id-me.ai proofing | Human proofing endpoint; response contract is TODO. |
| `PROOFING_URL`, `PROOFING_TOKEN` | custom-http proofing | Endpoint and bearer credential for the normalized proofing response. |
| `CATALOG_PATH` | One of the two | Local catalog path; default `./catalog.json`. |
| `CATALOG_URL`, `CATALOG_TOKEN` | One of the two | Remote catalog URL and optional bearer token. |
| `CATALOG_MAX_AGE_DAYS` | No | Review window; default `180`. |
| `AUDIT_PATH` | No | Hash-chained JSONL audit log; default `./audit.log.jsonl`. |
| `GOVGATE_MODE` | No | `observe` or `enforce`; default `enforce`. Observe returns `would_have_decided` and is not enforcement. |

If `IDP_INTROSPECT_URL` is absent, identity verification returns `idp_not_configured` and `evaluate_action` denies. Missing subject proofing, catalog errors, stale entries, and uncertain results do not produce an allow.

## Tools

- `verify_identity_and_delegation`: validates the caller token, agent, principal, delegated scopes, and expiry.
- `resolve_applicable_regimes`: reads the current catalog and returns applicable, uncertain, and stale entries with the strictest effect.
- `evaluate_action`: runs identity, delegation, subject proofing, and catalog checks; writes a hash-chained audit event and returns the decision and reason codes.
- `verify_audit_chain`: reports whether the local audit log's hash chain verifies.

The audit log includes principal/agent identifiers, scopes, provider names, proofing result metadata, catalog version, regime IDs, decision, and reason codes. It does not include raw tokens. Protect the file and move it to append-only storage before production use; the local hash chain detects edits but does not prevent deletion or replacement of the entire file.

This is an engineering outline, not legal advice. Have Compliance confirm every catalog entry and provider contract.
