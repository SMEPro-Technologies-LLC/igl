// Operator-installed connector manifest. No caller-supplied URL or credential.
import { readFileSync } from "node:fs";
import { canonical, sha256 } from "../platform/api/src/lib/crypto.js";

function endpoint(value, test) {
  const url = new URL(value);
  if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(test && url.protocol === "http:" && url.hostname === "127.0.0.1"))) throw new Error("Connector endpoints must be HTTPS (loopback HTTP only in tests)");
  return url.href;
}
export function loadConnectors(path, { test = false, env = process.env } = {}) {
  const items = path ? JSON.parse(readFileSync(path, "utf8")) : [];
  if (!Array.isArray(items)) throw new Error("Connector manifest must be an array");
  const connectors = new Map();
  for (const item of items) {
    const { id, tenantId, action, resourceType, dimensions, parameters = {}, regulatoryApprovers = [], requiresSignedInvocation = false, contextRetention = null, submitUrl, verifyUrl, credentialEnv, verifyCredentialEnv } = item;
    if (![id,tenantId,action,resourceType,credentialEnv,verifyCredentialEnv].every(v => typeof v === "string" && v.length > 0) || !dimensions || !Array.isArray(regulatoryApprovers) || typeof requiresSignedInvocation !== "boolean") throw new Error("Invalid connector manifest entry");
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) || Object.values(parameters).some(rule=>!rule || !["string","number","integer","boolean"].includes(rule.type))) throw new Error("Connector parameter rules must declare primitive types");
    if(contextRetention!==null&&(!contextRetention||!["internal","confidential","restricted"].includes(contextRetention.classification)||!Number.isInteger(contextRetention.days)||contextRetention.days<1||contextRetention.days>365||Object.keys(contextRetention).some(k=>!["classification","days"].includes(k))))throw new Error("Invalid context retention rule");
    const key = tenantId + ":" + id;
    if (connectors.has(key)) throw new Error("Duplicate connector");
    const publicConfig = { id,tenantId,action,resourceType,dimensions,parameters,regulatoryApprovers,requiresSignedInvocation,contextRetention,submitUrl:endpoint(submitUrl,test),verifyUrl:endpoint(verifyUrl,test) };
    if (publicConfig.submitUrl === publicConfig.verifyUrl) throw new Error("Verification must be a separate endpoint");
    const secret=name=>{
      if(env[name]&&env[name+"_FILE"])throw new Error("Ambiguous connector credential source");
      const value=env[name+"_FILE"]?readFileSync(env[name+"_FILE"],"utf8").trim():env[name];
      if(typeof value!=="string"||!value||/[\r\n]/.test(value))throw new Error("Missing or invalid connector credential");
      return value;
    };
    const credential=secret(credentialEnv),verifyCredential=secret(verifyCredentialEnv);
    // Separate read credential; a destination should grant it no write authority.
    if (credentialEnv === verifyCredentialEnv || credential === verifyCredential) throw new Error("Execution and verification credentials must be distinct");
    connectors.set(key, { ...publicConfig, fingerprint:sha256(canonical(publicConfig)), credential, verifyCredential });
  }
  return connectors;
}
async function limitedJson(response) {
  if (!response.ok || !response.body) throw new Error("destination_response_invalid");
  const reader = response.body.getReader();
  const chunks = []; let bytes = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read(); if (done) break;
      bytes += value.length; if (bytes > 65_536) throw new Error("destination_response_too_large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => {}); }
}
export async function submit(connector, envelope) {
  // No automatic retry; a lost response may mean the operation succeeded.
  const response = await fetch(connector.submitUrl, { method:"POST", redirect:"error", signal:AbortSignal.timeout(15_000), headers:{authorization:"Bearer "+connector.credential,"content-type":"application/json","idempotency-key":envelope.executionId}, body:JSON.stringify(envelope) });
  const ack = await limitedJson(response);
  return ack.executionId === envelope.executionId && ack.accepted === true;
}
export async function verify(connector, envelope) {
  const url = new URL(connector.verifyUrl);
  url.searchParams.set("executionId", envelope.executionId);
  const response = await fetch(url, { method:"GET", redirect:"error", signal:AbortSignal.timeout(10_000), headers:{authorization:"Bearer "+connector.verifyCredential,accept:"application/json"} });
  const state = await limitedJson(response);
  // Evidence must describe actual observed state, not just echo an acknowledgment.
  const verified = state.status === "applied" && state.executionId === envelope.executionId && state.tenantId === envelope.tenantId && state.requestHash === envelope.requestHash && canonical(state.resource) === canonical(envelope.operation.resource) && typeof state.evidenceRef === "string" && state.evidenceRef.length > 0 && state.evidenceRef.length <= 1024;
  return { verified, evidenceRef:verified ? state.evidenceRef : null, observedHash:sha256(canonical(state)) };
}

// Strict allow-list; tenants cannot supply arbitrary fields or policy dimensions.
export function checkParameters(connector, parameters) {
  const rules=connector.parameters;
  if(Object.keys(parameters).some(k=>!Object.hasOwn(rules,k))) return false;
  return Object.entries(rules).every(([k,rule])=>{
    if(!Object.hasOwn(parameters,k))return rule.required!==true;
    const value=parameters[k];
    const valid=rule.type==="integer"?Number.isSafeInteger(value):typeof value===rule.type;
    return valid && (typeof value!=="number"||Number.isFinite(value)) && (typeof value!=="string"||value.length<=(rule.maxLength??4096)) && (!rule.enum||rule.enum.includes(value)) && (typeof value!=="number"||((rule.min===undefined||value>=rule.min)&&(rule.max===undefined||value<=rule.max)));
  });
}
