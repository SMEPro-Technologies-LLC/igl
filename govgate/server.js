import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const DIMENSIONS = [
  "data_classes",
  "action_types",
  "subject_regions",
  "org_regions",
  "destination_regions",
  "sectors",
];
const EFFECT_RANK = { allow: 0, require_approval: 1, deny: 2 };
const WRITE_ACTIONS = new Set(["write", "send", "spend", "file"]);
const AUDIT_PATH = process.env.AUDIT_PATH ?? "./audit.log.jsonl";
let auditQueue = Promise.resolve();

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeStringList(value) {
  if (typeof value === "string") {
    return value.trim().split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(value) && value.every(nonEmptyString)) {
    return value.map((item) => item.trim());
  }
  return [];
}

function isoDate(value) {
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseExpiresAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 10_000_000_000 ? value : value * 1000;
  }
  if (nonEmptyString(value)) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function validateEndpoint(value) {
  const endpoint = new URL(value);
  const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  if (endpoint.username || endpoint.password
    || (endpoint.protocol !== "https:"
      && !(endpoint.protocol === "http:" && loopback.has(endpoint.hostname)))) {
    throw new Error("endpoint_must_use_https");
  }
  return endpoint.href;
}

function safeError(code, message) {
  return { ok: false, code, message };
}

function requireAction(action) {
  if (!isRecord(action)) {
    return safeError("invalid_action", "action must be an object");
  }
  const missing = DIMENSIONS.filter((dimension) => normalizeStringList(action[dimension]).length === 0);
  if (missing.length) {
    return safeError("missing_action_inputs", `Missing action dimensions: ${missing.join(", ")}`);
  }
  return { ok: true };
}

async function postJson(url, body, headers = {}) {
  if (!nonEmptyString(url)) throw new Error("provider_not_configured");
  const response = await fetch(validateEndpoint(url), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`provider_http_${response.status}`);
  return response.json();
}

async function introspectRfc7662(token) {
  const endpoint = process.env.IDP_INTROSPECT_URL;
  if (!nonEmptyString(endpoint)) throw new Error("idp_not_configured");
  const body = new URLSearchParams({ token });
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const clientId = process.env.IDP_CLIENT_ID;
  const clientSecret = process.env.IDP_CLIENT_SECRET;
  if (clientId || clientSecret) {
    if (!clientId || !clientSecret) throw new Error("idp_client_credentials_incomplete");
    headers.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  }
  const response = await fetch(validateEndpoint(endpoint), {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`idp_http_${response.status}`);
  const claims = await response.json();
  if (!isRecord(claims) || claims.active !== true) {
    return { verified: false, provider: "rfc7662" };
  }
  const act = isRecord(claims.act) ? claims.act : null;
  const scopes = normalizeStringList(claims.scope ?? claims.scopes);
  const expiresAt = parseExpiresAt(claims.exp);
  const principal = claims.sub;
  const agentId = act?.sub;
  const verified = nonEmptyString(principal)
    && nonEmptyString(agentId)
    && scopes.length > 0
    && expiresAt !== null
    && expiresAt > Date.now();
  return {
    verified,
    agent_id: agentId,
    principal,
    scopes,
    expires_at: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    provider: "rfc7662",
  };
}

async function introspectIdMeAi(token) {
  // TODO: Confirm id-me.ai's token verification endpoint and response contract.
  const endpoint = process.env.IDME_IDENTITY_ENDPOINT;
  const apiToken = process.env.IDME_API_TOKEN;
  if (!nonEmptyString(endpoint) || !nonEmptyString(apiToken)) {
    throw new Error("id_me_ai_not_configured");
  }
  const response = await postJson(
    endpoint,
    { token },
    { authorization: `Bearer ${apiToken}` },
  );
  return { ...response, provider: "id-me.ai" };
}

function validateIdentityResult(result) {
  if (!isRecord(result)) return { ...result, verified: false };
  const expiresAt = parseExpiresAt(result.expires_at);
  const scopes = normalizeStringList(result.scopes);
  const verified = result.verified === true
    && nonEmptyString(result.agent_id)
    && nonEmptyString(result.principal)
    && scopes.length > 0
    && expiresAt !== null
    && expiresAt > Date.now();
  return {
    verified,
    agent_id: result.agent_id,
    principal: result.principal,
    scopes,
    expires_at: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    provider: nonEmptyString(result.provider) ? result.provider : "unknown",
  };
}

async function verifyIdentityAndDelegation(token) {
  if (!nonEmptyString(token)) {
    return { ...safeError("missing_token", "An access token is required."), verified: false };
  }
  const provider = process.env.IDENTITY_PROVIDER ?? "rfc7662";
  try {
    let result;
    if (provider === "rfc7662") {
      result = await introspectRfc7662(token);
    } else if (provider === "id-me.ai") {
      result = await introspectIdMeAi(token);
    } else {
      return { ...safeError("unknown_identity_provider", "Unsupported identity provider."), verified: false };
    }
    return validateIdentityResult(result);
  } catch (error) {
    const code = error instanceof Error ? error.message : "identity_provider_error";
    return { ...safeError(code, "Identity and delegation could not be verified."), verified: false };
  }
}

async function proofSubject(subjectId) {
  if (!nonEmptyString(subjectId)) {
    return { verified: false, code: "missing_subject", level: null };
  }
  const provider = process.env.PROOFING_PROVIDER;
  if (!provider) {
    return { verified: false, code: "proofing_not_configured", level: null };
  }
  try {
    let response;
    if (provider === "id-me.ai") {
      // TODO: Confirm id-me.ai's human-proofing endpoint, levels, and evidence semantics.
      const endpoint = process.env.IDME_PROOFING_ENDPOINT;
      const apiToken = process.env.IDME_API_TOKEN;
      if (!nonEmptyString(endpoint) || !nonEmptyString(apiToken)) {
        return { verified: false, code: "proofing_not_configured", level: null };
      }
      response = await postJson(
        endpoint,
        { subject_id: subjectId },
        { authorization: `Bearer ${apiToken}` },
      );
    } else if (provider === "custom-http") {
      // TODO: Validate this normalized response shape against the selected provider's docs.
      const endpoint = process.env.PROOFING_URL;
      const proofingToken = process.env.PROOFING_TOKEN;
      if (!nonEmptyString(endpoint) || !nonEmptyString(proofingToken)) {
        return { verified: false, code: "proofing_not_configured", level: null };
      }
      response = await postJson(
        endpoint,
        { subject_id: subjectId },
        { authorization: `Bearer ${proofingToken}` },
      );
    } else {
      return { verified: false, code: "unknown_proofing_provider", level: null };
    }
    const level = response?.level;
    const verifiedAt = isoDate(response?.verified_at);
    const valid = isRecord(response)
      && response.verified === true
      && Number.isInteger(level)
      && level >= 0
      && level <= 3
      && verifiedAt !== null
      && Date.parse(verifiedAt) <= Date.now()
      && nonEmptyString(response.evidence_ref)
      && response.subject_id === subjectId;
    return {
      verified: valid,
      code: valid ? undefined : "invalid_proofing_response",
      level: valid ? level : null,
      provider: nonEmptyString(response?.provider) ? response.provider : provider,
      verified_at: verifiedAt,
      evidence_ref: nonEmptyString(response?.evidence_ref) ? response.evidence_ref : null,
    };
  } catch {
    return { verified: false, code: "proofing_provider_error", level: null };
  }
}

function catalogMaxAgeDays() {
  const value = Number(process.env.CATALOG_MAX_AGE_DAYS ?? 180);
  return Number.isFinite(value) && value >= 0 ? value : 180;
}

async function readCatalog() {
  const url = process.env.CATALOG_URL;
  if (nonEmptyString(url)) {
    const headers = {};
    if (process.env.CATALOG_TOKEN) {
      headers.authorization = `Bearer ${process.env.CATALOG_TOKEN}`;
    }
    const response = await fetch(validateEndpoint(url), {
      headers,
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`catalog_http_${response.status}`);
    return response.json();
  }
  const path = process.env.CATALOG_PATH ?? "./catalog.json";
  return JSON.parse(await readFile(path, "utf8"));
}

function entryIsStale(entry, maxAgeDays, now = Date.now()) {
  const reviewedAt = Date.parse(entry.reviewed_on);
  if (Number.isNaN(reviewedAt) || reviewedAt > now) return true;
  return now - reviewedAt > maxAgeDays * 86_400_000;
}

function entryMatchesDimension(patterns, values) {
  return patterns.includes("*") || patterns.some((pattern) => values.includes(pattern));
}

function resolveRegimes(action, catalog) {
  const validation = requireAction(action);
  if (!validation.ok) {
    return {
      applicable: [],
      uncertain: [],
      stale: [],
      strictest_effect: null,
      reasons: [validation.code],
      error: validation,
    };
  }
  if (!isRecord(catalog) || !Array.isArray(catalog.entries)) {
    return {
      applicable: [],
      uncertain: [],
      stale: [],
      strictest_effect: null,
      reasons: ["invalid_catalog"],
      error: safeError("invalid_catalog", "Catalog must contain an entries array."),
    };
  }
  const maxAgeDays = catalogMaxAgeDays();
  const applicable = [];
  const uncertain = [];
  const stale = [];
  for (const entry of catalog.entries) {
    if (!isRecord(entry) || !isRecord(entry.triggers) || !isRecord(entry.policy)) {
      uncertain.push({ id: entry?.id ?? null, reason: "invalid_catalog_entry" });
      continue;
    }
    if (entryIsStale(entry, maxAgeDays)) stale.push(entry);
    const dimensionsMatch = DIMENSIONS.map((dimension) => {
      const patterns = normalizeStringList(entry.triggers[dimension]);
      const values = normalizeStringList(action[dimension]);
      return patterns.length > 0 && entryMatchesDimension(patterns, values);
    });
    if (dimensionsMatch.every(Boolean)) {
      if (entry.certainty === "uncertain" || entry.status === "uncertain") uncertain.push(entry);
      else applicable.push(entry);
    } else if (dimensionsMatch.some(Boolean) && entry.status === "uncertain") {
      uncertain.push(entry);
    }
  }
  const effects = applicable
    .map((entry) => entry.policy.effect)
    .filter((effect) => Object.hasOwn(EFFECT_RANK, effect));
  const strictestEffect = effects.sort((left, right) => EFFECT_RANK[right] - EFFECT_RANK[left])[0] ?? null;
  const reasons = [];
  if (stale.length) reasons.push("stale_catalog_entries");
  if (uncertain.length) reasons.push("uncertain_regime_match");
  if (!applicable.length) reasons.push("no_applicable_regime");
  if (catalog.version === undefined) reasons.push("catalog_version_missing");
  return {
    catalog_version: catalog.version ?? null,
    applicable: applicable.map(({ id, regulator, jurisdiction, instrument, version, policy }) => ({
      id, regulator, jurisdiction, instrument, version, policy,
    })),
    uncertain: uncertain.map(({ id, regulator, jurisdiction, reason }) => ({
      id: id ?? null, regulator: regulator ?? null, jurisdiction: jurisdiction ?? null,
      reason: reason ?? "catalog_uncertain",
    })),
    stale: stale.map(({ id, regulator, reviewed_on }) => ({
      id: id ?? null, regulator: regulator ?? null, reviewed_on: reviewed_on ?? null,
    })),
    strictest_effect: strictestEffect,
    reasons,
  };
}

function decisionFrom({ identity, proof, regimes, action }) {
  const reasons = [...regimes.reasons];
  const missingInputs = [];
  if (identity.code === "missing_token") missingInputs.push("missing_token");
  if (proof.code === "missing_subject") missingInputs.push("missing_subject");
  if (["invalid_action", "missing_action_inputs"].includes(regimes.error?.code)) {
    missingInputs.push(regimes.error.code);
  }
  if (missingInputs.length) {
    return {
      decision: "escalate",
      reason_codes: missingInputs,
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  if (!identity.verified) {
    return {
      decision: "deny",
      reason_codes: [identity.code ?? "identity_or_delegation_unverified"],
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  if (!proof.verified) reasons.push(proof.code ?? "subject_proofing_unverified");
  if (regimes.error) reasons.push(regimes.error.code);
  const actionTypes = normalizeStringList(action?.action_types).map((value) => value.toLowerCase());
  const writeAction = actionTypes.some((type) => WRITE_ACTIONS.has(type));
  if (!regimes.applicable.length && writeAction) {
    return {
      decision: "deny",
      reason_codes: [...new Set([...reasons, "unmatched_write_action"])],
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
      escalation_target: "compliance",
    };
  }
  if (regimes.stale.length || regimes.uncertain.length || regimes.error
    || !regimes.applicable.length || !proof.verified) {
    return {
      decision: "escalate",
      reason_codes: [...new Set(reasons.length ? reasons : ["insufficient_evidence"])],
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  const invalidEffect = regimes.applicable.some(
    (entry) => !Object.hasOwn(EFFECT_RANK, entry.policy?.effect),
  );
  if (invalidEffect) {
    return {
      decision: "escalate",
      reason_codes: ["invalid_catalog_effect"],
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  const requiredAssurance = Math.max(
    ...regimes.applicable.map((entry) => Number(entry.policy?.min_assurance ?? 0)),
  );
  if (!Number.isInteger(requiredAssurance) || requiredAssurance < 0 || requiredAssurance > 3) {
    return {
      decision: "escalate",
      reason_codes: ["invalid_min_assurance"],
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  const requiredScopes = [];
  for (const entry of regimes.applicable) {
    if (!Array.isArray(entry.policy?.required_scopes)
      || entry.policy.required_scopes.length === 0
      || !entry.policy.required_scopes.every(nonEmptyString)) {
      return {
        decision: "escalate",
        reason_codes: ["delegation_scope_mapping_missing"],
        applicable: regimes.applicable,
        uncertain: regimes.uncertain,
        stale: regimes.stale,
        strictest_effect: regimes.strictest_effect,
      };
    }
    requiredScopes.push(...entry.policy.required_scopes);
  }
  const missingScopes = [...new Set(requiredScopes)]
    .filter((scope) => !identity.scopes.includes(scope.trim()));
  if (missingScopes.length) {
    return {
      decision: "deny",
      reason_codes: ["delegation_scope_missing"],
      missing_scopes: missingScopes,
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  if (proof.level < requiredAssurance) {
    return {
      decision: "escalate",
      reason_codes: ["subject_assurance_below_minimum"],
      required_assurance: requiredAssurance,
      actual_assurance: proof.level,
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  if (regimes.strictest_effect === "deny") {
    return {
      decision: "deny",
      reason_codes: ["regime_denies_action"],
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
    };
  }
  if (regimes.strictest_effect === "require_approval") {
    return {
      decision: "escalate",
      reason_codes: ["approval_required"],
      applicable: regimes.applicable,
      uncertain: regimes.uncertain,
      stale: regimes.stale,
      strictest_effect: regimes.strictest_effect,
      escalation_target: "compliance",
    };
  }
  return {
    decision: "allow",
    reason_codes: ["catalog_allows_action"],
    applicable: regimes.applicable,
    uncertain: regimes.uncertain,
    stale: regimes.stale,
    strictest_effect: regimes.strictest_effect,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(
      (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hashEntry(entry) {
  return createHash("sha256").update(canonicalJson(entry)).digest("hex");
}

async function writeAudit(record) {
  const operation = auditQueue.then(async () => {
    let previousHash = "0".repeat(64);
    try {
      const content = await readFile(AUDIT_PATH, "utf8");
      const lines = content.trimEnd().split("\n").filter(Boolean);
      if (lines.length) {
        const last = JSON.parse(lines.at(-1));
        if (typeof last.hash !== "string") throw new Error("invalid_audit_tail");
        previousHash = last.hash;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const payload = { ...record, previous_hash: previousHash };
    const entry = { ...payload, hash: hashEntry(payload) };
    await appendFile(AUDIT_PATH, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    return { hash: entry.hash };
  });
  auditQueue = operation.catch(() => {});
  return operation;
}

async function verifyAuditChain() {
  const content = await readFile(AUDIT_PATH, "utf8").catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (content === null) return { valid: true, entries: 0, head: null };
  const lines = content.split("\n").filter(Boolean);
  let previousHash = "0".repeat(64);
  for (let index = 0; index < lines.length; index += 1) {
    const entry = (() => {
      try {
        return JSON.parse(lines[index]);
      } catch {
        return null;
      }
    })();
    if (!isRecord(entry)) {
      return { valid: false, entries: index, failed_at: index, reason: "invalid_json" };
    }
    const { hash, ...payload } = entry;
    if (payload.previous_hash !== previousHash || hashEntry(payload) !== hash) {
      return { valid: false, entries: index, failed_at: index, reason: "hash_mismatch" };
    }
    previousHash = hash;
  }
  return { valid: true, entries: lines.length, head: lines.length ? previousHash : null };
}

const TOOL_DEFINITIONS = [
  {
    name: "verify_identity_and_delegation",
    description: "Verify token activity, agent identity, principal, delegated scopes, and expiry.",
    inputSchema: {
      type: "object",
      properties: { access_token: { type: "string" } },
      required: ["access_token"],
      additionalProperties: false,
    },
  },
  {
    name: "resolve_applicable_regimes",
    description: "Resolve catalog entries that apply to an action; returns uncertain and stale entries too.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "object",
          properties: Object.fromEntries(DIMENSIONS.map((key) => [key, {
            type: "array", items: { type: "string" }, minItems: 1,
          }])),
          required: DIMENSIONS,
          additionalProperties: false,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "evaluate_action",
    description: "Check identity, delegation, subject proofing, and the live regulator catalog before action.",
    inputSchema: {
      type: "object",
      properties: {
        access_token: { type: "string" },
        subject_id: { type: "string" },
        action: {
          type: "object",
          properties: Object.fromEntries(DIMENSIONS.map((key) => [key, {
            type: "array", items: { type: "string" }, minItems: 1,
          }])),
          required: DIMENSIONS,
          additionalProperties: false,
        },
      },
      required: ["access_token", "subject_id", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "verify_audit_chain",
    description: "Verify that the local hash-chained audit log has not been edited.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

async function handleTool(name, args) {
  if (name === "verify_identity_and_delegation") {
    return verifyIdentityAndDelegation(args.access_token);
  }
  if (name === "resolve_applicable_regimes") {
    const catalog = await readCatalog();
    return resolveRegimes(args.action, catalog);
  }
  if (name === "evaluate_action") {
    const subjectId = nonEmptyString(args.subject_id) ? args.subject_id : "";
    const [identity, proof, catalog] = await Promise.all([
      verifyIdentityAndDelegation(args.access_token),
      proofSubject(subjectId),
      readCatalog().catch(() => null),
    ]);
    const regimes = catalog === null
      ? {
        applicable: [],
        uncertain: [],
        stale: [],
        strictest_effect: null,
        catalog_version: null,
        reasons: ["catalog_unavailable"],
        error: safeError("catalog_unavailable", "Catalog could not be read."),
      }
      : resolveRegimes(args.action, catalog);
    const computed = decisionFrom({ identity, proof, regimes, action: args.action });
    const observe = process.env.GOVGATE_MODE === "observe";
    const result = observe
      ? { ...computed, decision: "observe", would_have_decided: computed.decision, mode: "observe" }
      : { ...computed, mode: "enforce" };
    const audit = await writeAudit({
      timestamp: new Date().toISOString(),
      decision: computed.decision,
      reason_codes: computed.reason_codes,
      agent_id: identity.agent_id ?? null,
      principal: identity.principal ?? null,
      scopes: identity.scopes ?? [],
      identity_provider: identity.provider ?? null,
      subject_ref: createHash("sha256").update(subjectId).digest("hex"),
      proofing_provider: proof.provider ?? null,
      proofing_level: proof.level ?? null,
      proofing_verified_at: proof.verified_at ?? null,
      evidence_ref: proof.evidence_ref ?? null,
      catalog_version: regimes.catalog_version ?? null,
      applicable_regime_ids: regimes.applicable.map((entry) => entry.id),
      stale_regime_ids: regimes.stale.map((entry) => entry.id),
      uncertain_regime_ids: regimes.uncertain.map((entry) => entry.id),
    });
    return { ...result, audit_hash: audit.hash };
  }
  if (name === "verify_audit_chain") return verifyAuditChain();
  throw new Error(`unknown_tool:${name}`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendToolResult(id, value, isError = false) {
  send({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(value) }],
      isError,
    },
  });
}

export { resolveRegimes, decisionFrom, proofSubject };

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", async (line) => {
  const request = (() => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })();
  if (request === null) {
    console.error("Ignoring malformed JSON-RPC input.");
    return;
  }
  if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    if (request?.id !== undefined) {
      send({ jsonrpc: "2.0", id: request.id, error: { code: -32600, message: "Invalid Request" } });
    }
    return;
  }
  if (request.method === "notifications/initialized") return;
  if (request.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: request.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "govgate-connector", version: "1.0.0" },
      },
    });
    return;
  }
  if (request.method === "tools/list") {
    send({ jsonrpc: "2.0", id: request.id, result: { tools: TOOL_DEFINITIONS } });
    return;
  }
  if (request.method === "tools/call") {
    try {
      const args = isRecord(request.params?.arguments) ? request.params.arguments : {};
      const value = await handleTool(request.params?.name, args);
      sendToolResult(request.id, value);
    } catch (error) {
      console.error("Tool call failed:", error instanceof Error ? error.message : "unknown error");
      sendToolResult(request.id, {
        decision: "escalate",
        reason_codes: ["gate_error"],
        message: "The gate could not complete its checks; do not perform the action.",
      }, true);
    }
    return;
  }
  if (request.id !== undefined) {
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } });
  }
});
}
