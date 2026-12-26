// Standalone protected execution surface. Reuses the existing platform identity,
// policy, audit and signer plus GovGate applicability and proofing.
import { readFileSync } from "node:fs";
import { authenticate, rateLimit } from "../platform/api/src/lib/auth.js";
import { E, json, readJson, uuid, nowIso } from "../platform/api/src/lib/http.js";
import { canonical, sha256, ServiceSigner } from "../platform/api/src/lib/crypto.js";
import { evaluate, rowToPolicy } from "../platform/api/src/lib/policy.js";
import { appendAudit, issueReceipt, storeDecision } from "../platform/api/src/lib/audit.js";
import { resolveRegimes, decisionFrom, proofSubject } from "../govgate/server.js";
import { issueInvocation } from "./invocation.mjs";
import { submit, verify, checkParameters } from "./connectors.mjs";
import { learningState } from "../platform/api/src/lib/subject.js";
import { roleMemberships, resolveApprovals, hasQuorum, activeApprovalIds } from "./approvals.mjs";

const DOMAIN = "IGL-EXECUTION-GRANT-v1:";
const hash = v => sha256(canonical(v));
const record = v => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v,label) => { if (typeof v !== "string" || !v.trim() || v.length > 256) throw E.unprocessable("Invalid "+label); return v; };
const id = v => str(v,"identifier");
const safe = (obj,allowed) => { if (!record(obj) || Object.keys(obj).some(k => !allowed.includes(k))) throw E.unprocessable("Unexpected or invalid request fields"); };
const exact = (a,b) => canonical(a) === canonical(b);

export function createGateway({ db, transaction, env, signer, connectors, catalogPath, proof = proofSubject, commercial }) {
  const get = (sql,...args) => db.prepare(sql).bind(...args).first();
  const all = async (sql,...args) => (await db.prepare(sql).bind(...args).all()).results;
  const run = async (sql,...args) => (await db.prepare(sql).bind(...args).run()).meta;
  const tx = transaction;
  const identity = (tenant,who) => get("SELECT * FROM identities WHERE tenant_id=? AND id=? AND status='active'",tenant,who);
  const connector = (tenant,op) => {
    const c = connectors.get(tenant+":"+op.connectorId);
    if (!c || c.action !== op.action || c.resourceType !== op.resource.type) throw E.forbidden("Connector/action/resource type is not registered");
    return c;
  };
  async function liveKey(p, scope) {
    if (p.expiresAt && p.expiresAt<=Date.now()) throw E.unauthorized("Access token expired");
    const key = await get("SELECT * FROM api_keys WHERE id=? AND tenant_id=? AND identity_id=? AND status='active'",p.keyId,p.tenantId,p.identityId);
    if (!key || !(await identity(p.tenantId,p.identityId)) || !JSON.parse(key.scopes).includes(scope) || !p.scopes.includes(scope)) throw E.forbidden("Verified tenant-bound identity and scope required");
    return key;
  }
  async function delegate(p, op) {
    const d = await get("SELECT * FROM runtime_delegations WHERE tenant_id=? AND id=? AND agent_id=? AND revoked_at IS NULL AND expires_at>?",p.tenantId,op.delegationId,p.identityId,Date.now());
    if (!d || d.connector_id !== op.connectorId || d.action !== op.action || d.resource_type !== op.resource.type || d.resource_id !== op.resource.id || !(await identity(p.tenantId,d.principal_id))) throw E.forbidden("No active delegation covers this exact operation");
    return d;
  }
  const freshProof = async who => {
    const result = await proof(who);
    const when = Date.parse(result?.verified_at);
    if (!result?.verified || !Number.isInteger(result.level) || result.level < 0 || result.level > 3 || !result.evidence_ref || !Number.isFinite(when) || when > Date.now() || Date.now()-when > 86_400_000) throw E.forbidden("Current verified human proof is required");
    return result;
  };
  function operation(body) {
    safe(body,["delegationId","connectorId","action","resource","parameters"]);
    safe(body.resource,["type","id","version"]);
    const op = {delegationId:id(body.delegationId),connectorId:id(body.connectorId),action:str(body.action,"action"),resource:{type:str(body.resource.type,"resource type"),id:id(body.resource.id),version:str(body.resource.version,"resource version")},parameters:body.parameters??{}};
    if (!record(op.parameters) || Buffer.byteLength(JSON.stringify(op.parameters)) > 64_000) throw E.unprocessable("Parameters must be a bounded JSON object");
    return op;
  }
  async function assess(p,op,pr) {
    await liveKey(p,"igl.execute");
    const d = await delegate(p,op), c = connector(p.tenantId,op);
    if (!checkParameters(c,op.parameters)) throw E.unprocessable("Operation parameters do not match the installed connector schema");
    let catalog; try { catalog = JSON.parse(readFileSync(catalogPath,"utf8")); } catch { throw E.forbidden("Authoritative catalog unavailable"); }
    if (!catalog.version) throw E.forbidden("Catalog version missing");
    const regimes = resolveRegimes(c.dimensions,catalog);
    const applicable = decisionFrom({identity:{verified:true,scopes:JSON.parse(d.scopes)},proof:pr,regimes,action:c.dimensions});
    const memberships = await roleMemberships(db,p.tenantId);
    const actor = {identityId:p.identityId,organizationId:null,roleIds:[...new Set(memberships.filter(m=>m.identityId===p.identityId).map(m=>m.roleId))].sort()};
    const policies = (await all("SELECT * FROM policies WHERE tenant_id=? AND status='active' ORDER BY id",p.tenantId)).map(rowToPolicy);
    const decision = evaluate(policies,{actor,action:op.action,resource:op.resource,context:{jurisdiction:p.jurisdiction||p.tenantJurisdiction,delegatedPrincipalId:d.principal_id,connectorId:c.id,resourceVersion:op.resource.version}});
    const regulatoryApproval = applicable.decision==="escalate" && exact(applicable.reason_codes,["approval_required"]);
    const approvals = await resolveApprovals(decision.requiredApprovals,regulatoryApproval?c.regulatoryApprovers:[],{actorId:p.identityId,memberships,identity:who=>identity(p.tenantId,who)});
    const approvers = approvals?.approvers??[], approvalRequirements=approvals?.requirements??[];
    const approvedRegime = applicable.decision==="allow" || (regulatoryApproval && c.regulatoryApprovers.length>0);
    const policyOkay = (decision.effect==="allow" || decision.effect==="conditional") && decision.policiesMatched.length>0 && !decision.obligations.length && (decision.effect!=="conditional" || decision.requiredApprovals.length>0);
    const allowed = policyOkay && approvedRegime && approvals!==null;
    // Include the underlying certified relationship IDs and effective windows, not
    // only the resulting roles, so replacement/revocation invalidates prior approval.
    const relevantMemberships=memberships.filter(m=>m.identityId===p.identityId||approvalRequirements.some(r=>r.roleId===m.roleId));
    const fingerprint = hash({policies:decision.policiesMatched,requiredApprovals:approvalRequirements,roleMemberships:relevantMemberships,regimes:applicable.applicable,catalog:hash(catalog),connector:c.fingerprint,delegation:{id:d.id,principal:d.principal_id,expires:d.expires_at,scopes:JSON.parse(d.scopes)},jurisdiction:p.jurisdiction||p.tenantJurisdiction});
    const verdict={...decision,effect:!allowed?"deny":approvalRequirements.length?"conditional":"allow",reasonCodes:[...decision.reasonCodes,...applicable.reason_codes,...(approvals===null?["approval_requirement_unresolved"]:[])],requiredApprovals:allowed?approvalRequirements.map(({candidates:_,...r})=>r):[]};
    return {decision,verdict,applicable,approvers,approvalRequirements,allowed,fingerprint,c,d,actor};
  }
  async function current(p,op) {
    const d = await delegate(p,op);
    const pr = await freshProof(d.principal_id);
    return assess(p,op,pr);
  }
  async function find(p,executionId) {
    const row = await get("SELECT * FROM runtime_executions WHERE tenant_id=? AND id=?",p.tenantId,executionId);
    if (!row) throw E.notFound();
    return row;
  }
  function owned(p,row) {
    if (row.actor_id !== p.identityId || row.key_id !== p.keyId) throw E.notFound();
  }
  const view = row => ({executionId:row.id,status:row.status,requestHash:row.request_hash,decision:JSON.parse(row.decision_json),receiptId:row.receipt_id,outcome:row.outcome_json?JSON.parse(row.outcome_json):null});
  async function evidence(p,row,event,details={}) {
    const op = JSON.parse(row.request_json), decision = JSON.parse(row.decision_json).verdict;
    await appendAudit(db,p.tenantId,{eventType:"runtime."+event,actor:p.actor,resource:{type:op.resource.type,id:op.resource.id},action:op.action,decisionId:decision.decisionId,details:{executionId:row.id,requestHash:row.request_hash,policyHash:row.policy_hash,...details}});
    const receipt = await issueReceipt(db,signer,p.tenantId,{actor:p.actor,authorityDecision:decision,policiesEvaluated:decision.policyDecisionIds,output:{executionId:row.id,status:row.status,requestHash:row.request_hash,policyHash:row.policy_hash,...details}});
    await run("UPDATE runtime_executions SET receipt_id=?,updated_at=? WHERE id=? AND tenant_id=?",receipt.receiptId,nowIso(),row.id,p.tenantId);
    return receipt;
  }
  async function recheck(p,row) {
    const a = await current(p,JSON.parse(row.request_json));
    if (!a.allowed || a.fingerprint!==row.policy_hash) throw E.conflict("Authority, catalog, connector or policy changed; request a new execution");
    return a;
  }
  async function requireApprovals(row,a) {
    if(!hasQuorum(a.approvalRequirements,await activeApprovalIds(db,row,a.approvalRequirements)))throw E.conflict("Required approval quorum is absent, expired or revoked");
  }
  async function contextDecision(p,row,action,classification) {
    const op=JSON.parse(row.request_json);
    const roles=(await roleMemberships(db,p.tenantId)).filter(m=>m.identityId===p.identityId).map(m=>m.roleId);
    const policies=(await all("SELECT * FROM policies WHERE tenant_id=? AND status='active' ORDER BY id",p.tenantId)).map(rowToPolicy);
    return evaluate(policies,{actor:{...p.actor,roleIds:roles},action,resource:op.resource,context:{classification,jurisdiction:p.jurisdiction||p.tenantJurisdiction,connectorId:op.connectorId,resourceVersion:op.resource.version,purpose:"governed_execution_context"}});
  }
  const contextAllowed=d=>d.effect==="allow"&&d.policiesMatched.length>0&&!d.obligations.length&&!d.requiredApprovals.length;
  async function retainContext(p,row,c,receipt) {
    const retention=c.contextRetention;
    if(!retention||row.status!=="verified"||row.actor_id!==p.identityId)return;
    try {
      const a=await recheck(p,row);
      await requireApprovals(row,a);
      const principal=a.d.principal_id;
      if((await learningState(db,p.tenantId,p.identityId)).paused||(await learningState(db,p.tenantId,principal)).paused)return;
      const decision=await contextDecision(p,row,"runtime.context.retain",retention.classification);
      if(!contextAllowed(decision))return;
      await storeDecision(db,p.tenantId,decision);
      await appendAudit(db,p.tenantId,{eventType:"runtime.context_retained",actor:p.actor,resource:{type:"execution",id:row.id},action:"runtime.context.retain",decisionId:decision.decisionId,details:{classification:retention.classification,sourceReceiptId:receipt.receiptId}});
      // Store only a permissioned pointer; actual evidence remains in the existing
      // execution/audit stores. The pointer is never used as an authorization input.
      await run("INSERT OR IGNORE INTO runtime_context_refs VALUES (?,?,?,?,?,?,?,?)",row.id,p.tenantId,p.identityId,principal,receipt.receiptId,retention.classification,Date.now()+retention.days*86400000,nowIso());
    } catch { /* lack of permission or unavailable proof quarantines context, not the verified execution */ }
  }
  async function readContext(p,row) {
    owned(p,row);
    const ref=await get("SELECT * FROM runtime_context_refs WHERE tenant_id=? AND execution_id=? AND owner_id=? AND expires_at>?",p.tenantId,row.id,p.identityId,Date.now());
    if(!ref||row.status!=="verified")throw E.notFound("No reusable verified context");
    const a=await recheck(p,row);await requireApprovals(row,a);
    if(a.d.principal_id!==ref.principal_id||(await learningState(db,p.tenantId,p.identityId)).paused||(await learningState(db,p.tenantId,ref.principal_id)).paused)throw E.forbidden("Context access is no longer authorized");
    // A subject's reset/forget blocks older references; execution evidence is
    // retained for audit but does not become reusable learning.
    if(await get("SELECT 1 FROM audit_events WHERE tenant_id=? AND event_type IN ('subject.reset','subject.forgotten') AND occurred_at>=? AND (json_extract(resource,'$.id')=? OR json_extract(resource,'$.id')=?) LIMIT 1",p.tenantId,ref.retained_at,p.identityId,ref.principal_id))throw E.forbidden("Subject controls invalidated context");
    const decision=await contextDecision(p,row,"runtime.context.read",ref.classification);
    if(!contextAllowed(decision))throw E.forbidden("Reusable context requires an explicit current policy allow");
    await storeDecision(db,p.tenantId,decision);
    await appendAudit(db,p.tenantId,{eventType:"runtime.context_read",actor:p.actor,resource:{type:"execution",id:row.id},action:"runtime.context.read",decisionId:decision.decisionId,details:{sourceReceiptId:ref.receipt_id}});
    const refreshed=await recheck(p,row);await requireApprovals(row,refreshed);
    await liveKey(p,"igl.execute");
    const finalContext=await contextDecision(p,row,"runtime.context.read",ref.classification);
    if(!contextAllowed(finalContext)||!exact(finalContext.policiesMatched,decision.policiesMatched)||await get("SELECT 1 FROM learning_state WHERE tenant_id=? AND identity_id IN (?,?) AND paused=1",p.tenantId,p.identityId,ref.principal_id)||await get("SELECT 1 FROM audit_events WHERE tenant_id=? AND event_type IN ('subject.reset','subject.forgotten') AND occurred_at>=? AND json_extract(resource,'$.id') IN (?,?) LIMIT 1",p.tenantId,ref.retained_at,p.identityId,ref.principal_id))throw E.forbidden("Context authority changed");
    if(ref.expires_at<=Date.now()||!await get("SELECT 1 FROM runtime_context_refs WHERE execution_id=? AND tenant_id=?",row.id,p.tenantId))throw E.notFound();
    const op=JSON.parse(row.request_json);
    return json({executionId:row.id,sourceReceiptId:ref.receipt_id,classification:ref.classification,expiresAt:new Date(ref.expires_at).toISOString(),state:"verified_observation",resource:op.resource,observedHash:JSON.parse(row.outcome_json).observedHash,decisionId:decision.decisionId});
  }
  async function reconcile(p,row,c,acked) {
    const envelope={executionId:row.id,tenantId:row.tenant_id,requestHash:row.request_hash,operation:JSON.parse(row.request_json)};
    let observed={verified:false,evidenceRef:null,observedHash:null};
    try { observed=await verify(c,envelope); } catch { /* uncertain is an explicit outcome */ }
    const outcome={acknowledged:acked??null,...observed};
    await run("UPDATE runtime_executions SET status=?,outcome_json=?,updated_at=? WHERE tenant_id=? AND id=? AND status IN ('dispatching','unverified')",observed.verified?"verified":"unverified",JSON.stringify(outcome),nowIso(),p.tenantId,row.id);
    const updated=await find(p,row.id);
    const receipt=await evidence(p,updated,updated.status,{outcome:JSON.parse(updated.outcome_json)});
    if(observed.verified)await retainContext(p,updated,c,receipt);
    return view(await find(p,row.id));
  }
  return async function handle(request) {
    const url = new URL(request.url), path=url.pathname;
    if (!(path==="/v1/executions" || path.startsWith("/v1/executions/") || path==="/v1/delegations" || path.startsWith("/v1/delegations/") || path==="/v1/runtime/admin" || path==="/v1/runtime/review-queue")) return null;
    const p=await authenticate({request,env,db,signer,route:{scopes:[],keyHeader:true},url});
    await rateLimit(db,env,"runtime:"+p.keyId,request.method==="GET"?1:5);
    if (path==="/v1/delegations" && request.method==="POST") {
      await liveKey(p,"igl.admin"); const b=await readJson(request);
      safe(b,["principalId","agentId","connectorId","action","resourceType","resourceId","scopes","expiresAt"]);
      const principal=id(b.principalId), agent=id(b.agentId), connectorId=id(b.connectorId), action=str(b.action,"action"), resourceType=str(b.resourceType,"resource type"), resourceId=id(b.resourceId), expires=Date.parse(b.expiresAt);
      if ((await identity(p.tenantId,principal))?.type!=="person" || !(await identity(p.tenantId,agent)) || principal===agent || !Array.isArray(b.scopes) || !b.scopes.length || b.scopes.some(s=>typeof s!=="string"||!s.trim()) || !Number.isFinite(expires) || expires<=Date.now() || expires>Date.now()+90*86400000) throw E.unprocessable("Delegation requires separate active identities, explicit scopes and bounded expiry");
      connector(p.tenantId,{connectorId,action,resource:{type:resourceType}});
      const delegationId=uuid();
      await appendAudit(db,p.tenantId,{eventType:"runtime.delegation_created",actor:p.actor,resource:{type:"delegation",id:delegationId},details:{agentId:agent,principalId:principal,action,connectorId,resourceId,expires}});
      await liveKey(p,"igl.admin");
      await run("INSERT INTO runtime_delegations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)",delegationId,p.tenantId,principal,agent,connectorId,action,resourceType,resourceId,JSON.stringify(b.scopes),expires,p.identityId,nowIso());
      return json({delegationId,expiresAt:new Date(expires).toISOString()},201);
    }
    const rev=path.match(/^\/v1\/delegations\/([^/]+)\/revoke$/);
    if (rev && request.method==="POST") {
      await liveKey(p,"igl.admin"); const result=await run("UPDATE runtime_delegations SET revoked_at=? WHERE tenant_id=? AND id=? AND revoked_at IS NULL",nowIso(),p.tenantId,rev[1]);
      if (!result.changes) throw E.notFound();
      await appendAudit(db,p.tenantId,{eventType:"runtime.delegation_revoked",actor:p.actor,resource:{type:"delegation",id:rev[1]}});
      return json({status:"revoked"});
    }
    if(path==="/v1/runtime/admin"&&request.method==="GET"){
      await liveKey(p,"igl.admin");
      const counts=await all("SELECT status,count(*) AS count FROM runtime_executions WHERE tenant_id=? GROUP BY status",p.tenantId);
      const installed=[...connectors.values()].filter(c=>c.tenantId===p.tenantId).map(c=>({id:c.id,action:c.action,resourceType:c.resourceType,requiresSignedInvocation:c.requiresSignedInvocation,contextRetention:c.contextRetention,fingerprint:c.fingerprint}));
      const policies=(await all("SELECT * FROM policies WHERE tenant_id=? ORDER BY created_at DESC LIMIT 100",p.tenantId)).map(rowToPolicy);
      const delegations=await all("SELECT id,principal_id AS principalId,agent_id AS agentId,connector_id AS connectorId,action,resource_id AS resourceId,expires_at AS expiresAt,revoked_at AS revokedAt FROM runtime_delegations WHERE tenant_id=? ORDER BY created_at DESC LIMIT 100",p.tenantId);
      const executions=await all("SELECT id AS executionId,status,receipt_id AS receiptId,updated_at AS updatedAt FROM runtime_executions WHERE tenant_id=? ORDER BY created_at DESC LIMIT 100",p.tenantId);
      const agents=await all("SELECT id,type,display_name AS displayName,status FROM identities WHERE tenant_id=? AND type IN ('system','agent') ORDER BY created_at DESC LIMIT 100",p.tenantId);
      const keys=(await all("SELECT id AS clientId,identity_id AS identityId,label,scopes,status FROM api_keys WHERE tenant_id=? ORDER BY created_at DESC LIMIT 100",p.tenantId)).map(k=>({...k,scopes:JSON.parse(k.scopes)}));
      return json({tenantId:p.tenantId,counts,connectors:installed,policies,delegations,executions,agents,keys});
    }
    if (env.RUNTIME_REQUIRE_OIDC && p.via!=="oidc") throw E.unauthorized("Trusted issuer access token required for protected execution");
    await liveKey(p,"igl.execute");
    if(path==="/v1/runtime/review-queue"&&request.method==="GET"){
      if((await identity(p.tenantId,p.identityId))?.type!=="person")throw E.forbidden("Human approver identity required");
      const roles=await roleMemberships(db,p.tenantId);
      const candidates=await all("SELECT * FROM runtime_executions WHERE tenant_id=? AND status='awaiting_approval' AND EXISTS(SELECT 1 FROM json_each(json_extract(decision_json,'$.approvers')) WHERE value=?) ORDER BY created_at DESC LIMIT 100",p.tenantId,p.identityId);
      return json({items:candidates.filter(r=>r.actor_id!==p.identityId&&JSON.parse(r.decision_json).approvalRequirements.some(x=>x.candidates.includes(p.identityId)&&(x.identityId===p.identityId||roles.some(m=>m.identityId===p.identityId&&m.roleId===x.roleId)))).map(r=>({executionId:r.id,requestHash:r.request_hash,policyHash:r.policy_hash,operation:JSON.parse(r.request_json),status:r.status}))});
    }
    if (path==="/v1/executions" && request.method==="POST") {
      const op=operation(await readJson(request)), requestHash=hash(op), idem=str(request.headers.get("idempotency-key"),"idempotency key");
      const existing=()=>get("SELECT * FROM runtime_executions WHERE tenant_id=? AND actor_id=? AND idem_key=?",p.tenantId,p.identityId,idem);
      let row=await existing();
      if (row) { owned(p,row); if (row.request_hash!==requestHash) throw E.conflict("Idempotency key already reserved for another operation"); return json(view(row)); }
      const a=await current(p,op), executionId=uuid();
      const status=!a.allowed?"denied":a.approvers.length?"awaiting_approval":"approved";
      // Reserve before a side effect; repeated concurrent requests share one row.
      await tx(()=>run("INSERT OR IGNORE INTO runtime_executions(id,tenant_id,actor_id,key_id,delegation_id,idem_key,request_hash,request_json,decision_json,policy_hash,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",executionId,p.tenantId,p.identityId,p.keyId,op.delegationId,idem,requestHash,JSON.stringify(op),JSON.stringify({policy:a.decision,verdict:a.verdict,applicability:a.applicable,approvers:a.approvers,approvalRequirements:a.approvalRequirements,connectorFingerprint:a.c.fingerprint}),a.fingerprint,status,nowIso(),nowIso()));
      row=await existing(); owned(p,row); if(row.request_hash!==requestHash) throw E.conflict("Idempotency conflict");
      if(row.id===executionId) { await storeDecision(db,p.tenantId,a.verdict); await evidence(p,row,"requested"); }
      return json(view(await find(p,row.id)),row.id===executionId?201:200);
    }
    const m=path.match(/^\/v1\/executions\/([^/]+)(?:\/(approve|grant|dispatch|verify|context))?$/);
    if(!m) throw E.notFound();
    let row=await find(p,m[1]); const action=m[2];
    const recorded=JSON.parse(row.decision_json);
    if(action==="context"&&request.method==="GET")return readContext(p,row);
    if(action==="context"&&request.method==="DELETE"){
      const ref=await get("SELECT * FROM runtime_context_refs WHERE execution_id=? AND tenant_id=?",row.id,p.tenantId);
      if(!ref||![ref.owner_id,ref.principal_id].includes(p.identityId))throw E.notFound();
      await appendAudit(db,p.tenantId,{eventType:"runtime.context_forgotten",actor:p.actor,resource:{type:"execution",id:row.id},details:{sourceReceiptId:ref.receipt_id}});
      await run("DELETE FROM runtime_context_refs WHERE execution_id=? AND tenant_id=?",row.id,p.tenantId);
      return json({status:"forgotten"});
    }
    if (action==="approve" && request.method==="POST") {
      if (!recorded.approvers.includes(p.identityId) || row.actor_id===p.identityId || (await identity(p.tenantId,p.identityId))?.type!=="person") throw E.forbidden("Named independent approver required");
      const b=await readJson(request); safe(b,["decision","requestHash","policyHash"]);
      if(!["approve","reject"].includes(b.decision) || b.requestHash!==row.request_hash || b.policyHash!==row.policy_hash) throw E.conflict("Approval must bind exact request and policy hash");
      const roleRequirements=recorded.approvalRequirements??[];
      const currentMemberships=await roleMemberships(db,p.tenantId);
      if(!roleRequirements.some(r=>r.candidates.includes(p.identityId)&&(r.identityId===p.identityId||currentMemberships.some(m=>m.identityId===p.identityId&&m.roleId===r.roleId))))throw E.forbidden("Current certified approval authority required; request a new execution if authority changed");
      const pr=await freshProof(p.identityId);
      await appendAudit(db,p.tenantId,{eventType:"runtime.approval_intent",actor:p.actor,resource:{type:"execution",id:row.id},details:{decision:b.decision,requestHash:row.request_hash,policyHash:row.policy_hash,proofRef:pr.evidence_ref}});
      await liveKey(p,"igl.execute");
      await tx(async()=>{ row=await find(p,row.id); if(row.status!=="awaiting_approval") throw E.conflict("Approval is no longer pending"); if(await get("SELECT 1 FROM runtime_approvals WHERE execution_id=? AND approver_id=?",row.id,p.identityId)) throw E.conflict("Approver already decided"); await run("INSERT INTO runtime_approvals VALUES(?,?,?,?,?,?,?,?,?)",row.id,p.tenantId,p.identityId,p.keyId,b.decision,row.request_hash,row.policy_hash,pr.evidence_ref,nowIso()); if(b.decision==="reject")await run("UPDATE runtime_executions SET status='rejected' WHERE id=?",row.id); else if(hasQuorum(roleRequirements,await activeApprovalIds(db,row,roleRequirements)))await run("UPDATE runtime_executions SET status='approved' WHERE id=?",row.id); });
      await evidence(p,await find(p,row.id),"approval_recorded",{decision:b.decision,approver:p.identityId,proofRef:pr.evidence_ref});
      return json(view(await find(p,row.id)));
    }
    if (!action && request.method==="GET") {
      if (row.actor_id!==p.identityId && !recorded.approvers.includes(p.identityId)) { if(!p.scopes.includes("igl.admin"))throw E.notFound(); await liveKey(p,"igl.admin"); }
      return json({...view(row),policyHash:row.policy_hash,operation:JSON.parse(row.request_json)});
    }
    if (action==="verify" && (row.actor_id!==p.identityId || row.key_id!==p.keyId)) await liveKey(p,"igl.admin");
    else owned(p,row);
    if (action==="grant" && request.method==="POST") {
      if(!["approved","ready"].includes(row.status) || !row.receipt_id) throw E.conflict("Execution is not approved and durably recorded");
      const a=await recheck(p,row); await requireApprovals(row,a); await commercial?.check(p.tenantId);
      const claims={grantId:uuid(),executionId:row.id,tenantId:p.tenantId,actorId:p.identityId,keyId:p.keyId,delegationId:row.delegation_id,requestHash:row.request_hash,policyHash:row.policy_hash,expiresAt:Date.now()+60_000};
      const grant={claims,signature:await signer.sign(DOMAIN,claims),signer:signer.id};
      await appendAudit(db,p.tenantId,{eventType:"runtime.grant_intent",actor:p.actor,resource:{type:"execution",id:row.id},details:{grantId:claims.grantId,requestHash:row.request_hash,policyHash:row.policy_hash}});
      await tx(async()=>{row=await find(p,row.id); if(!["approved","ready"].includes(row.status))throw E.conflict("Execution is not approved"); await requireApprovals(row,a);await run("UPDATE runtime_executions SET status='ready',grant_id=?,grant_exp=?,grant_json=? WHERE id=?",claims.grantId,claims.expiresAt,JSON.stringify(grant),row.id);});
      await evidence(p,await find(p,row.id),"grant_issued",{grantId:claims.grantId,expiresAt:claims.expiresAt});
      return json({executionId:row.id,grant});
    }
    if (action==="dispatch" && request.method==="POST") {
      const b=await readJson(request); safe(b,["grant"]);
      if(row.status!=="ready" || !row.grant_json || !exact(b.grant,JSON.parse(row.grant_json)) || row.grant_exp<=Date.now() || !ServiceSigner.verify(DOMAIN,b.grant.claims,signer.pub(),b.grant.signature)) throw E.conflict("Missing, expired, invalid or consumed execution grant");
      const a=await recheck(p,row); await requireApprovals(row,a);
      await tx(async()=>{row=await find(p,row.id);if(row.status!=="ready"||row.grant_id!==b.grant.claims.grantId||row.grant_exp<=Date.now())throw E.conflict("Grant is consumed or expired");await requireApprovals(row,a);const consumed=await run("UPDATE runtime_executions SET status='dispatching',grant_json=NULL,updated_at=? WHERE id=? AND tenant_id=? AND status='ready' AND grant_id=? AND grant_exp>?",nowIso(),row.id,p.tenantId,b.grant.claims.grantId,Date.now());if(consumed.changes!==1)throw E.conflict("Grant is consumed or expired");await commercial?.admit(p.tenantId,row.id);});
      // Durable admission evidence must exist before the destination sees a call.
      const dispatchReceipt=await evidence(p,await find(p,row.id),"dispatch_started",{grantId:b.grant.claims.grantId});
      let latest;
      try { latest=await recheck(p,row); await requireApprovals(row,latest); if(row.grant_exp<=Date.now())throw E.conflict("Grant expired before connector invocation"); await commercial?.check(p.tenantId); }
      catch(error) { await run("UPDATE runtime_executions SET status='invalidated',updated_at=? WHERE id=? AND status='dispatching'",nowIso(),row.id); await evidence(p,await find(p,row.id),"invalidated"); throw error; }
      let ack=false;
      try {
        const envelope={executionId:row.id,tenantId:p.tenantId,requestHash:row.request_hash,operation:JSON.parse(row.request_json)};
        if(latest.c.requiresSignedInvocation) envelope.authorization=await issueInvocation(signer,envelope,{policyHash:row.policy_hash,grantId:b.grant.claims.grantId,receiptId:dispatchReceipt.receiptId,expiresAt:row.grant_exp});
        if(latest.c.requiresSignedInvocation){
          latest=await recheck(p,row);await requireApprovals(row,latest);
          if(envelope.authorization.claims.expiresAt<=Date.now()||row.grant_exp<=Date.now())throw E.conflict("Authorization expired before destination invocation");
        }
        await commercial?.check(p.tenantId);
        ack=await submit(latest.c,envelope);
      } catch { /* never retry a potentially applied operation */ }
      return json(await reconcile(p,row,latest.c,ack));
    }
    if (action==="verify" && request.method==="POST") {
      if(row.status!=="unverified" && !(row.status==="dispatching" && Date.now()-Date.parse(row.updated_at)>45_000))throw E.conflict("Verification requires an unverified or abandoned dispatch");
      // Do not require the original grant to remain active for read-only reconciliation.
      const c=connector(p.tenantId,JSON.parse(row.request_json));
      if(c.fingerprint!==recorded.connectorFingerprint)throw E.conflict("Original connector configuration is required for verification; escalate to the operator");
      return json(await reconcile(p,row,c,row.outcome_json?JSON.parse(row.outcome_json).acknowledged:null));
    }
    throw E.notFound();
  };
}
