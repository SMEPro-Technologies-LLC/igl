// Destination-facing authorization; never returned to the requesting agent.
import { canonical, sha256, ServiceSigner } from "../platform/api/src/lib/crypto.js";
const DOMAIN = "IGL-CONNECTOR-INVOCATION-v1:";
const TTL = 15_000;
const id = value => typeof value === "string" && value.length > 0 && value.length <= 256;
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export async function issueInvocation(signer, envelope, {policyHash, grantId, receiptId, expiresAt}, now = Date.now()) {
  const claims = {executionId:envelope.executionId,tenantId:envelope.tenantId,connectorId:envelope.operation.connectorId,
    action:envelope.operation.action,requestHash:envelope.requestHash,policyHash,grantId,receiptId,
    issuedAt:now,expiresAt:Math.min(now+TTL,expiresAt)};
  if (claims.expiresAt <= now) throw new Error("Invocation expired");
  return {signer:signer.id,claims,signature:await signer.sign(DOMAIN,claims)};
}
export function verifyInvocation(envelope, {signerId, publicKey, tenantId, connectorId, action}, now = Date.now()) {
  const a=envelope?.authorization, c=a?.claims;
  if (!c || !envelope.operation || a.signer!==signerId || !id(a.signer) || typeof a.signature!=="string" || !id(publicKey)) return false;
  if (![c.executionId,c.tenantId,c.connectorId,c.action,c.grantId,c.receiptId].every(id) || !digest(c.requestHash) || !digest(c.policyHash)) return false;
  if (c.executionId!==envelope.executionId || c.tenantId!==tenantId || c.tenantId!==envelope.tenantId ||
    c.connectorId!==connectorId || c.connectorId!==envelope.operation.connectorId || c.action!==action ||
    c.action!==envelope.operation.action || c.requestHash!==envelope.requestHash ||
    c.requestHash!==sha256(canonical(envelope.operation))) return false;
  if (!Number.isSafeInteger(c.issuedAt) || !Number.isSafeInteger(c.expiresAt) || c.issuedAt>now ||
    c.expiresAt<=now || c.expiresAt<=c.issuedAt || c.expiresAt-c.issuedAt>TTL) return false;
  return ServiceSigner.verify(DOMAIN,c,publicKey,a.signature);
}
