import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { startRuntime } from "../deploy/standalone/server.mjs";
import { RuntimeClient } from "./client.mjs";
import { verifyInvocation } from "./invocation.mjs";
import { ServiceSigner, DOMAIN_RECEIPT } from "../platform/api/src/lib/crypto.js";

const postgresUrl=process.env.IGL_TEST_POSTGRES_URL;
const pgSigner=ServiceSigner.generate("igl-postgres-test");
const pgEnv=postgresUrl?{IGL_STORAGE:"postgres",IGL_POSTGRES_URL:postgresUrl,IGL_POSTGRES_MIGRATE:"1",SIGNER_ID:pgSigner.id,SIGNING_KEY_PEM:pgSigner.toPem()}:{};
for(const storage of ["sqlite",...(postgresUrl?["postgres"]:[])])test("standalone platform and protected execution lifecycle ("+storage+")",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-runtime-"));
  const dbPath=join(dir,"db.sqlite");
  let rt, calls=0, acknowledge=true, verifyApplied=true, proofAvailable=true;
  const applied=new Map();
  const destination=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.method==="POST" && req.url==="/submit"){
      assert.equal(req.headers.authorization,"Bearer write-test");
      let body="";for await(const part of req)body+=part;
      const operation=JSON.parse(body);
      assert.equal(verifyInvocation(operation,{signerId:rt.signer.id,publicKey:rt.signer.pub(),tenantId:operation.tenantId,connectorId:"fixture",action:"report.submit"}),true);
      assert.equal(operation.authorization.claims.executionId,operation.executionId);
      assert.ok(operation.authorization.claims.receiptId);
      calls++;
      applied.set(operation.executionId,{executionId:operation.executionId,tenantId:operation.tenantId,requestHash:operation.requestHash,resource:operation.operation.resource,status:"applied",evidenceRef:"fixture:"+operation.executionId});
      res.statusCode=acknowledge?200:503;return res.end(JSON.stringify({executionId:operation.executionId,accepted:acknowledge}));
    }
    const url=new URL(req.url,"http://localhost");
    assert.equal(req.headers.authorization,"Bearer read-test");
    const result=verifyApplied?applied.get(url.searchParams.get("executionId")):null;
    return res.end(JSON.stringify(result??{status:"unknown"}));
  });
  await new Promise(resolve=>destination.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{if(rt)await rt.close();await new Promise(resolve=>destination.close(resolve));rmSync(dir,{recursive:true,force:true});});
  const env={IGL_ENV:"sandbox",RATE_BURST:"100000",WRITE_SECRET:"write-test",READ_SECRET:"read-test",...(storage==="postgres"?pgEnv:{})};
  const proof=async who=>({verified:proofAvailable,level:2,verified_at:new Date().toISOString(),evidence_ref:"synthetic-proof:"+who});
  const start=()=>startRuntime({env,dbPath,port:0,test:true,proof});
  rt=await start();
  async function call(method,path,body,key,tenant,expected,headers={}){
    const r=await fetch(rt.baseUrl+path,{method,headers:{"content-type":"application/json",...(key?{authorization:"Bearer "+key,"x-igl-tenant-id":tenant}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
    const out=await r.json();
    if(expected!==undefined)assert.equal(r.status,expected,method+" "+path+": "+JSON.stringify(out));
    return {status:r.status,...out};
  }
  assert.equal((await call("GET","/v1/health",undefined,null,null,200)).status,"ok");
  const contract=await call("GET","/v1/runtime/openapi.json",undefined,null,null,200);
  assert.equal(contract.openapi,"3.1.0");assert.equal(Object.keys(contract.paths).length,13);
  assert.ok((await call("GET","/v1/runtime/capabilities",undefined,null,null,200)).features.includes("named-and-role-approvals"));
  const signup=()=>call("POST","/sandbox/signup",{organization:"Fixture company",email:"fixture@example.invalid"},null,null,201);
  const a=await signup(), b=await signup();
  const admin=(method,path,body,status)=>call(method,path,body,a.apiKey,a.tenantId,status);
  const supervisor=await admin("POST","/v1/identities",{type:"person",displayName:"Fixture Supervisor"},201);
  const agent=await admin("POST","/v1/identities",{type:"system",displayName:"Fixture Agent"},201);
  const agentKey=await admin("POST","/admin/keys",{identityId:agent.id,scopes:["igl.execute","igl.read"]},201);
  const approverKey=await admin("POST","/admin/keys",{identityId:supervisor.id,scopes:["igl.execute","igl.read"]},201);
  // Foreign identity IDs cannot be bound to keys.
  await admin("POST","/admin/keys",{identityId:b.identityId,scopes:["igl.execute"]},404);
  await admin("POST","/v1/policies",{name:"Workflow conditional",version:"1",effect:"conditional",status:"active",rule:{actions:["workflow.run"],approvals:[{authorityType:"supervisor",identityId:supervisor.id,count:1}]}},201);
  const wf=await admin("POST","/v1/workflows",{name:"Fixture workflow",version:"1",status:"active",steps:[{id:"set",type:"transform",config:{set:{prepared:true}}}]},201);
  const parked=await admin("POST","/v1/workflows/"+wf.id+"/runs",{},202);
  assert.equal(parked.status,"awaiting_approval");
  await admin("POST","/v1/policies",{name:"Filing approval",version:"1",status:"active",effect:"conditional",rule:{actions:["report.submit"],resourceTypes:["report"],approvals:[{authorityType:"supervisor",identityId:supervisor.id,count:1}]}},201);
  await admin("POST","/v1/policies",{name:"Retain verified context",version:"1",status:"active",effect:"allow",rule:{actions:["runtime.context.retain","runtime.context.read"],resourceTypes:["report"]}},201);
  const dimensions={data_classes:["test"],action_types:["filing"],subject_regions:["US-TX"],org_regions:["US-TX"],destination_regions:["US-TX"],sectors:["energy"]};
  env.IGL_CONNECTORS_FILE=join(dir,"connectors.json");
  env.IGL_CATALOG_FILE=join(dir,"catalog.json");
  const origin="http://127.0.0.1:"+destination.address().port;
  const makeCatalog=(effect="allow",date=new Date().toISOString())=>writeFileSync(env.IGL_CATALOG_FILE,JSON.stringify({version:"fixture-1",entries:[{id:"test",regulator:"synthetic",jurisdiction:"US-TX",instrument:"fixture",version:"1",reviewed_on:date,triggers:dimensions,policy:{effect,min_assurance:2,required_scopes:["report:submit"]}}]}));
  makeCatalog();
  writeFileSync(env.IGL_CONNECTORS_FILE,JSON.stringify([{id:"fixture",tenantId:a.tenantId,action:"report.submit",resourceType:"report",dimensions,parameters:{period:{type:"string",required:true,maxLength:7}},submitUrl:origin+"/submit",verifyUrl:origin+"/verify",credentialEnv:"WRITE_SECRET",verifyCredentialEnv:"READ_SECRET",requiresSignedInvocation:true,contextRetention:{classification:"confidential",days:30}}]));
  await rt.close();rt=await start();
  const delegation=await admin("POST","/v1/delegations",{principalId:a.identityId,agentId:agent.id,connectorId:"fixture",action:"report.submit",resourceType:"report",resourceId:"r1",scopes:["report:submit"],expiresAt:new Date(Date.now()+3600_000).toISOString()},201);
  const op={delegationId:delegation.delegationId,connectorId:"fixture",action:"report.submit",resource:{type:"report",id:"r1",version:"v3"},parameters:{period:"2026-11"}};
  const asAgent=(method,path,body,status,headers)=>call(method,path,body,agentKey.apiKey,a.tenantId,status,headers);
  const approve=(method,path,body,status)=>call(method,path,body,approverKey.apiKey,a.tenantId,status);
  const request=(op,key,status=201)=>asAgent("POST","/v1/executions",op,status,{"idempotency-key":key});
  // Reject caller-supplied identity, unknown parameters, wrong resource, tenant crossing.
  await request({...op,actor:{identityId:supervisor.id}},"actor-spoof",422);
  await request({...op,parameters:{period:"2026-11",destination:"https://invalid.example"}},"bad-parameters",422);
  await request({...op,resource:{...op.resource,id:"r2"}},"wrong-resource",403);
  await call("POST","/v1/executions",op,agentKey.apiKey,b.tenantId,403,{"idempotency-key":"other-tenant"});
  assert.equal(calls,0);
  const client=new RuntimeClient({baseUrl:rt.baseUrl,tenantId:a.tenantId,accessToken:async()=>agentKey.apiKey,test:true});
  const first=await client.propose(op,"first");
  assert.equal(first.status,"awaiting_approval");
  assert.equal((await request(op,"first",200)).executionId,first.executionId);
  await request({...op,resource:{...op.resource,version:"v4"}},"first",409);
  const path="/v1/executions/"+first.executionId;
  await asAgent("POST",path+"/grant",{},409);
  const dashboard=await admin("GET","/v1/runtime/admin",undefined,200);
  assert.equal(dashboard.connectors[0].requiresSignedInvocation,true);
  assert.equal(dashboard.connectors[0].credential,undefined);
  await asAgent("GET","/v1/runtime/admin",undefined,403);
  const queue=await approve("GET","/v1/runtime/review-queue",undefined,200);
  assert.equal(queue.items[0].executionId,first.executionId);
  await asAgent("GET","/v1/runtime/review-queue",undefined,403);
  const pending=await approve("GET",path,undefined,200);
  assert.equal(pending.operation.resource.version,"v3");
  await asAgent("POST",path+"/approve",{decision:"approve",requestHash:first.requestHash,policyHash:pending.policyHash},403);
  await approve("POST",path+"/approve",{decision:"approve",requestHash:"different",policyHash:pending.policyHash},409);
  assert.equal(calls,0);
  const accepted=await approve("POST",path+"/approve",{decision:"approve",requestHash:first.requestHash,policyHash:pending.policyHash},200);
  assert.equal(accepted.status,"approved");
  const grant=(await asAgent("POST",path+"/grant",{},200)).grant;
  await asAgent("POST",path+"/dispatch",{grant:{...grant,signature:"invalid"}},409);
  assert.equal(calls,0);
  const [x,y]=await Promise.all([asAgent("POST",path+"/dispatch",{grant}),asAgent("POST",path+"/dispatch",{grant})]);
  const verified=[x,y].find(v=>v.status==="verified");
  assert.ok(verified,JSON.stringify([x,y]));assert.equal(calls,1);
  assert.equal([x,y].filter(v=>v.status===409).length,1);
  const receipt=await asAgent("GET","/v1/audit/receipts/"+verified.receiptId,undefined,200);
  const {signature,publicKey,signer,alg,status,...signed}=receipt;
  assert.equal(alg,"Ed25519");assert.equal(ServiceSigner.verify(DOMAIN_RECEIPT,signed,publicKey,signature),true);
  const context=await client.context(first.executionId);
  assert.equal(context.sourceReceiptId,verified.receiptId);assert.equal(context.state,"verified_observation");
  await approve("GET",path+"/context",undefined,404);
  await call("GET",path+"/context",undefined,b.apiKey,b.tenantId,404);
  // Restart: the claim persists and cannot be replayed.
  await rt.close();rt=await start();
  await asAgent("POST",path+"/dispatch",{grant},409);assert.equal(calls,1);
  assert.equal((await asAgent("GET",path+"/context",undefined,200)).sourceReceiptId,verified.receiptId);
  await asAgent("DELETE",path+"/context",undefined,200);
  await asAgent("GET",path+"/context",undefined,404);
  // Unknown acknowledgment and independent read remain uncertain until reconciliation.
  const next=await request({...op,resource:{...op.resource,version:"v4"}},"next");
  const p2="/v1/executions/"+next.executionId;
  const detail=await approve("GET",p2,undefined,200);
  await approve("POST",p2+"/approve",{decision:"approve",requestHash:next.requestHash,policyHash:detail.policyHash},200);
  const g2=(await asAgent("POST",p2+"/grant",{},200)).grant;
  acknowledge=false;verifyApplied=false;
  assert.equal((await asAgent("POST",p2+"/dispatch",{grant:g2},200)).status,"unverified");
  assert.equal(calls,2);
  await asAgent("GET",p2+"/context",undefined,404);
  verifyApplied=true;
  assert.equal((await asAgent("POST",p2+"/verify",{},200)).status,"verified");assert.equal(calls,2);
  await asAgent("GET",p2+"/context",undefined,200);
  await rt.db.prepare("UPDATE runtime_context_refs SET expires_at=? WHERE execution_id=?").bind(Date.now()-1,next.executionId).run();
  await asAgent("GET",p2+"/context",undefined,404);
  // Explicit regulatory deny blocks a policy allow/conditional.
  makeCatalog("deny");
  const deny=await request(op,"deny");
  assert.equal(deny.status,"denied");await asAgent("POST","/v1/executions/"+deny.executionId+"/grant",{},409);
  makeCatalog("allow",new Date(Date.now()-365*86400000).toISOString());
  assert.equal((await request(op,"stale")).status,"denied");
  makeCatalog();
  proofAvailable=false;
  await request(op,"missing-proof",403);
  proofAvailable=true;
  const rejectable=await request(op,"rejectable");
  const rejectionPath="/v1/executions/"+rejectable.executionId;
  const rejectedDetail=await approve("GET",rejectionPath,undefined,200);
  assert.equal((await approve("POST",rejectionPath+"/approve",{decision:"reject",requestHash:rejectable.requestHash,policyHash:rejectedDetail.policyHash},200)).status,"rejected");
  await asAgent("POST",rejectionPath+"/grant",{},409);
  const changed=await request(op,"changed");
  const changePath="/v1/executions/"+changed.executionId;
  const changedDetail=await approve("GET",changePath,undefined,200);
  await approve("POST",changePath+"/approve",{decision:"approve",requestHash:changed.requestHash,policyHash:changedDetail.policyHash},200);
  const changedGrant=(await asAgent("POST",changePath+"/grant",{},200)).grant;
  const changedCatalog=JSON.parse((await import("node:fs")).readFileSync(env.IGL_CATALOG_FILE,"utf8"));changedCatalog.version="fixture-2";
  writeFileSync(env.IGL_CATALOG_FILE,JSON.stringify(changedCatalog));
  await asAgent("POST",changePath+"/dispatch",{grant:changedGrant},409);
  assert.equal(calls,2);
  makeCatalog();
  const expired=await request(op,"expired-grant");
  const expiredPath="/v1/executions/"+expired.executionId;
  const expiredDetail=await approve("GET",expiredPath,undefined,200);
  await approve("POST",expiredPath+"/approve",{decision:"approve",requestHash:expired.requestHash,policyHash:expiredDetail.policyHash},200);
  const expiredGrant=(await asAgent("POST",expiredPath+"/grant",{},200)).grant;
  // Test the clock boundary without sleeping 60s. Never modify production state.
  await rt.db.prepare("UPDATE runtime_executions SET grant_exp=? WHERE id=?").bind(Date.now()-1,expired.executionId).run();
  await asAgent("POST",expiredPath+"/dispatch",{grant:expiredGrant},409);
  assert.equal(calls,2);
  const revocable=await request(op,"revocable");
  const p3="/v1/executions/"+revocable.executionId;
  const d3=await approve("GET",p3,undefined,200);
  await approve("POST",p3+"/approve",{decision:"approve",requestHash:revocable.requestHash,policyHash:d3.policyHash},200);
  const g3=(await asAgent("POST",p3+"/grant",{},200)).grant;
  await admin("POST","/v1/delegations/"+delegation.delegationId+"/revoke",{},200);
  await asAgent("POST",p3+"/dispatch",{grant:g3},403);assert.equal(calls,2);
  // Certified graph roles and distinct-person quorums, including overlapping requirements.
  const role=await admin("POST","/v1/identities",{type:"other",schemaType:"igl.runtime.role",displayName:"Production reviewer"},201);
  const other=await admin("POST","/v1/identities",{type:"person",displayName:"Second reviewer"},201);
  const third=await admin("POST","/v1/identities",{type:"person",displayName:"Third reviewer"},201);
  const otherKey=await admin("POST","/admin/keys",{identityId:other.id,scopes:["igl.execute"]},201);
  const thirdKey=await admin("POST","/admin/keys",{identityId:third.id,scopes:["igl.execute"]},201);
  const roster=(who,status="certified",extra={})=>admin("POST","/v1/graph/relationships",{fromId:who,type:"igl.runtime.holds_role",toId:role.id,status,...extra},201);
  await roster(supervisor.id);await roster(other.id);await roster(third.id,"proposed");
  await roster(agent.id); // Agent role can affect policy, but it cannot count as a human approver.
  await roster(third.id,"certified",{effectiveTo:new Date(Date.now()-60_000).toISOString()});
  await admin("POST","/v1/policies",{name:"Two production reviewers",version:"1",status:"active",effect:"conditional",rule:{actions:["report.submit"],resourceTypes:["report"],approvals:[{authorityType:"reviewer",roleId:role.id,count:2}]}},201);
  const d4=await admin("POST","/v1/delegations",{principalId:a.identityId,agentId:agent.id,connectorId:"fixture",action:"report.submit",resourceType:"report",resourceId:"r1",scopes:["report:submit"],expiresAt:new Date(Date.now()+3600_000).toISOString()},201);
  const roleOp={...op,delegationId:d4.delegationId};
  const noQuorum=await request(roleOp,"no-distinct-quorum");
  assert.equal(noQuorum.status,"denied");
  assert.ok(noQuorum.decision.verdict.reasonCodes.includes("approval_requirement_unresolved"));
  await roster(third.id);
  const roleRequest=await request(roleOp,"role-quorum");
  assert.equal(roleRequest.status,"awaiting_approval");
  assert.deepEqual(roleRequest.decision.verdict.subject.roleIds,[role.id]);
  const rp="/v1/executions/"+roleRequest.executionId;
  const rd=await approve("GET",rp,undefined,200);
  const approvalBody={decision:"approve",requestHash:rd.requestHash,policyHash:rd.policyHash};
  assert.equal((await approve("POST",rp+"/approve",approvalBody,200)).status,"awaiting_approval");
  const reviewer=(key)=>call("POST",rp+"/approve",approvalBody,key.apiKey,a.tenantId,200);
  assert.equal((await reviewer(otherKey)).status,"awaiting_approval");
  await asAgent("POST",rp+"/grant",{},409);
  assert.equal((await reviewer(thirdKey)).status,"approved");
  const roleGrant=(await asAgent("POST",rp+"/grant",{},200)).grant;
  await admin("POST","/admin/keys/revoke",{clientId:thirdKey.clientId},200);
  await asAgent("POST",rp+"/dispatch",{grant:roleGrant},409);
  assert.equal(calls,2);
  // A second request demonstrates independent quorum and recovery after agent revocation.
  const replacement=await admin("POST","/admin/keys",{identityId:third.id,scopes:["igl.execute"]},201);
  // Existing platform MCP transport is extended, not replaced. No approval or
  // credential-issuing tool is exposed; tool calls use the authenticated agent.
  const readKey=await admin("POST","/admin/keys",{identityId:agent.id,scopes:["igl.read"]},201);
  const mcp=async(method,params,key=agentKey)=>{const reply=await call("POST","/v1/mcp",{jsonrpc:"2.0",id:1,method,params},key.apiKey,a.tenantId,200);return reply.result;};
  const mcpTools=(await mcp("tools/list",{})).tools;
  assert.equal(mcpTools.length,12);
  assert.ok(mcpTools.some(t=>t.name==="whoami"));
  assert.ok(mcpTools.some(t=>t.name==="dispatch_governed_execution"&&t.annotations.destructiveHint===true));
  assert.ok(!mcpTools.some(t=>t.name.includes("approve")||t.name.includes("grant")));
  assert.equal((await mcp("tools/list",{},readKey)).tools.length,7);
  const tool=(name,args,key)=>mcp("tools/call",{name,arguments:args},key);
  assert.equal((await tool("request_governed_execution",{idempotencyKey:"unauthorized-tool",operation:roleOp},readKey)).isError,true);
  assert.equal((await tool("request_governed_execution",{idempotencyKey:"spoof-tool",operation:roleOp,actor:supervisor.id})).isError,true);
  const recovery=(await tool("request_governed_execution",{idempotencyKey:"admin-verification",operation:roleOp})).structuredContent;
  assert.equal((await tool("dispatch_governed_execution",{executionId:recovery.executionId})).isError,true);
  assert.equal(calls,2);
  const recoveryPath="/v1/executions/"+recovery.executionId;
  const recoveryDetails=await approve("GET",recoveryPath,undefined,200);
  const recoveryApproval={decision:"approve",requestHash:recoveryDetails.requestHash,policyHash:recoveryDetails.policyHash};
  for(const key of [approverKey,otherKey,replacement])await call("POST",recoveryPath+"/approve",recoveryApproval,key.apiKey,a.tenantId,200);
  const recoveryGrant=(await asAgent("POST",recoveryPath+"/grant",{},200)).grant;
  await admin("POST",recoveryPath+"/dispatch",{grant:recoveryGrant},404);
  verifyApplied=false;
  const dispatched=await tool("dispatch_governed_execution",{executionId:recovery.executionId});
  assert.equal(dispatched.structuredContent.status,"unverified");assert.equal(calls,3);
  assert.equal(dispatched.structuredContent.grant,undefined);
  assert.equal((await tool("dispatch_governed_execution",{executionId:recovery.executionId})).isError,true);assert.equal(calls,3);
  assert.equal((await tool("get_governed_execution",{executionId:recovery.executionId})).structuredContent.status,"unverified");
  await admin("POST","/admin/keys/revoke",{clientId:agentKey.clientId},200);
  await call("POST",recoveryPath+"/verify",{},b.apiKey,b.tenantId,404);
  verifyApplied=true;
  assert.equal((await admin("POST",recoveryPath+"/verify",{},200)).status,"verified");assert.equal(calls,3);
});

test("shared PostgreSQL replicas enforce WellReporter staging end to end", {skip:!postgresUrl}, async t=>{
  const {startWellReporterSandbox}=await import("./wellreporter-sandbox.mjs");
  const {DatabaseSync}=await import("node:sqlite");
  const {canonical,sha256,GENESIS}=await import("../platform/api/src/lib/crypto.js");
  const {rowToEvent,eventBody}=await import("../platform/api/src/lib/audit.js");
  const dir=mkdtempSync(join(tmpdir(),"igl-staging-ha-"));
  const dbPath=join(dir,"wellreporter.sqlite");
  const env={IGL_ENV:"sandbox",RATE_BURST:"100000",WR_WRITE:"fixture-write-only",WR_READ:"fixture-read-only",...pgEnv};
  const promotion=process.env.IGL_TEST_FAILOVER_SCRIPT;
  let proxy, switchPrimary;
  if(promotion){
    const {createServer,connect}=await import("node:net");
    const uri=new URL(postgresUrl),connections=new Set();let target=Number(uri.port);
    assert.ok(Number(process.env.IGL_TEST_POSTGRES_STANDBY_PORT)>0);
    proxy=createServer(client=>{
      const server=connect(target,"127.0.0.1");connections.add(client);connections.add(server);
      for(const [socket,peer] of [[client,server],[server,client]]){
        socket.on("error",()=>peer.destroy());socket.on("close",()=>{connections.delete(socket);peer.destroy();});
      }
      client.pipe(server).pipe(client);
    });
    await new Promise(resolve=>proxy.listen(0,"127.0.0.1",resolve));
    uri.hostname="127.0.0.1";uri.port=String(proxy.address().port);env.IGL_POSTGRES_URL=uri.href;
    switchPrimary=()=>{target=Number(process.env.IGL_TEST_POSTGRES_STANDBY_PORT);for(const socket of connections)socket.destroy();};
    t.after(()=>{for(const socket of connections)socket.destroy();proxy.close();});
  }
  const proof=async who=>({verified:true,level:2,verified_at:new Date().toISOString(),evidence_ref:"synthetic-proof:"+who});
  const launch=()=>startRuntime({env,port:0,test:true,proof});
  let a=await launch();
  const cleanup=[];
  t.after(async()=>{await Promise.allSettled([a?.close(),...cleanup.map(close=>close())]);rmSync(dir,{recursive:true,force:true});});
  async function call(rt,method,path,body,key,tenant,expected,headers={}){
    const r=await fetch(rt.baseUrl+path,{method,headers:{"content-type":"application/json",...(key?{authorization:"Bearer "+key,"x-igl-tenant-id":tenant}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
    const out=await r.json();if(expected!==undefined)assert.equal(r.status,expected,method+" "+path+": "+JSON.stringify(out));return {httpStatus:r.status,...out};
  }
  const tenant=await call(a,"POST","/sandbox/signup",{organization:"Synthetic WellReporter operator",email:"fixture@example.invalid"},null,null,201);
  const foreign=await call(a,"POST","/sandbox/signup",{organization:"Other tenant",email:"other@example.invalid"},null,null,201);
  const admin=(rt,method,path,body,status)=>call(rt,method,path,body,tenant.apiKey,tenant.tenantId,status);
  const supervisor=await admin(a,"POST","/v1/identities",{type:"person",displayName:"Staging supervisor"},201);
  const agent=await admin(a,"POST","/v1/identities",{type:"system",displayName:"Staging reporting agent"},201);
  const actorKey=await admin(a,"POST","/admin/keys",{identityId:agent.id,scopes:["igl.execute","igl.read"]},201);
  const approverKey=await admin(a,"POST","/admin/keys",{identityId:supervisor.id,scopes:["igl.execute","igl.read"]},201);
  await admin(a,"POST","/v1/policies",{name:"Filing supervisor approval",version:"1",status:"active",effect:"conditional",rule:{actions:["production_report.submit"],resourceTypes:["production_report"],approvals:[{authorityType:"supervisor",identityId:supervisor.id,count:1}]}},201);
  const base={id:"synthetic-november",version:"v3",operatorId:"synthetic-operator",period:"2026-11",leaseId:"lease-a",sourceLeaseIds:["lease-a","lease-a"]};
  const destination=await startWellReporterSandbox({dbPath,tenantId:tenant.tenantId,connectorId:"wellreporter",signerId:a.signer.id,publicKey:a.signer.pub(),writeToken:env.WR_WRITE,readToken:env.WR_READ,reports:[base,{...base,version:"v4",sourceLeaseIds:["foreign-lease"]}]});
  cleanup.push(()=>destination.close());
  const dimensions={data_classes:["test"],action_types:["filing"],subject_regions:["US-TX"],org_regions:["US-TX"],destination_regions:["US-TX"],sectors:["energy"]};
  env.IGL_CONNECTORS_FILE=join(dir,"connectors.json");env.IGL_CATALOG_FILE=join(dir,"catalog.json");
  writeFileSync(env.IGL_CONNECTORS_FILE,JSON.stringify([{id:"wellreporter",tenantId:tenant.tenantId,action:"production_report.submit",resourceType:"production_report",dimensions,parameters:{operatorId:{type:"string",required:true,maxLength:80},period:{type:"string",required:true,maxLength:7}},submitUrl:destination.baseUrl+"/submit",verifyUrl:destination.baseUrl+"/verify",credentialEnv:"WR_WRITE",verifyCredentialEnv:"WR_READ",requiresSignedInvocation:true}]));
  writeFileSync(env.IGL_CATALOG_FILE,JSON.stringify({version:"fixture-1",entries:[{id:"test",regulator:"synthetic",jurisdiction:"US-TX",instrument:"fixture",version:"1",reviewed_on:new Date().toISOString(),triggers:dimensions,policy:{effect:"allow",min_assurance:2,required_scopes:["report:submit"]}}]}));
  // Real RS256 access-token validation against an operator-pinned staging issuer.
  const {generateKeyPairSync,sign}=await import("node:crypto");
  const issuer="https://staging-issuer.example.invalid",audience="igl-staging";
  const {privateKey,publicKey:issuerPublicKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  env.IGL_OIDC_FILE=join(dir,"oidc.json");env.IGL_REQUIRE_OIDC="1";
  writeFileSync(env.IGL_OIDC_FILE,JSON.stringify({issuers:[{issuer,audience,keys:[{...issuerPublicKey.export({format:"jwk"}),kid:"staging",alg:"RS256"}],bindings:[
    {subject:"agent",clientId:"staging-agent",tenantId:tenant.tenantId,keyId:actorKey.clientId,identityId:agent.id,kind:"workload",scopes:["igl.execute","igl.read"]},
    {subject:"supervisor",clientId:"staging-supervisor",tenantId:tenant.tenantId,keyId:approverKey.clientId,identityId:supervisor.id,kind:"person",scopes:["igl.execute","igl.read"]}
  ]}]}));
  const token=(subject,overrides={})=>{
    const now=Math.floor(Date.now()/1000);
    const parts=[{alg:"RS256",typ:"at+jwt",kid:"staging"},{iss:issuer,aud:audience,sub:subject,client_id:"staging-"+subject,scope:"igl.execute igl.read",iat:now,exp:now+300,...overrides}].map(x=>Buffer.from(JSON.stringify(x)).toString("base64url")).join(".");
    return parts+"."+sign("sha256",Buffer.from(parts),privateKey).toString("base64url");
  };
  await a.close();a=await launch();const b=await launch();
  cleanup.push(()=>b.close());
  const delegation=await admin(a,"POST","/v1/delegations",{principalId:tenant.identityId,agentId:agent.id,connectorId:"wellreporter",action:"production_report.submit",resourceType:"production_report",resourceId:base.id,scopes:["report:submit"],expiresAt:new Date(Date.now()+3600_000).toISOString()},201);
  const op={delegationId:delegation.delegationId,connectorId:"wellreporter",action:"production_report.submit",resource:{type:"production_report",id:base.id,version:base.version},parameters:{operatorId:base.operatorId,period:base.period}};
  const act=(rt,method,path,body,status,headers)=>call(rt,method,path,body,token("agent"),tenant.tenantId,status,headers);
  const approve=(rt,method,path,body,status)=>call(rt,method,path,body,token("supervisor"),tenant.tenantId,status);
  const propose=(rt,operation,idem,status)=>act(rt,"POST","/v1/executions",operation,status,{"idempotency-key":idem});
  const count=()=>{const db=new DatabaseSync(dbPath,{readOnly:true});try{return db.prepare("SELECT count(*) AS n FROM sandbox_submissions").get().n;}finally{db.close();}};
  assert.equal((await fetch(destination.baseUrl+"/submit",{method:"POST",headers:{authorization:"Bearer "+env.WR_WRITE,"content-type":"application/json"},body:JSON.stringify({operation:op})})).status,403);
  await call(b,"POST","/v1/executions",op,token("agent"),foreign.tenantId,403,{"idempotency-key":"cross-tenant"});
  await call(a,"POST","/v1/executions",op,actorKey.apiKey,tenant.tenantId,401,{"idempotency-key":"local-key"});
  await call(a,"POST","/v1/executions",op,token("agent",{aud:"wrong"}),tenant.tenantId,401,{"idempotency-key":"bad-issuer"});
  const requests=await Promise.all([propose(a,op,"same"),propose(b,op,"same")]);
  assert.deepEqual(requests.map(r=>r.httpStatus).sort(),[200,201]);assert.equal(requests[0].executionId,requests[1].executionId);
  const item=requests[0],path="/v1/executions/"+item.executionId;
  assert.equal(item.status,"awaiting_approval");
  await act(b,"POST",path+"/grant",{},409);
  await propose(b,{...op,resource:{...op.resource,version:"v4"}},"same",409);
  const pending=await approve(b,"GET",path,undefined,200);
  const approval={decision:"approve",requestHash:item.requestHash,policyHash:pending.policyHash};
  await act(a,"POST",path+"/approve",approval,403);
  await approve(a,"POST",path+"/approve",{...approval,requestHash:"altered"},409);
  assert.equal(count(),0);
  assert.equal((await approve(b,"POST",path+"/approve",approval,200)).status,"approved");
  const grant=(await act(a,"POST",path+"/grant",{},200)).grant;
  const results=await Promise.all([act(a,"POST",path+"/dispatch",{grant}),act(b,"POST",path+"/dispatch",{grant})]);
  assert.deepEqual(results.map(r=>r.httpStatus).sort(),[200,409]);
  const final=results.find(r=>r.status==="verified");assert.ok(final);assert.equal(count(),1);
  // An optional physical standby drill preserves the stable writer endpoint.
  // CI provisions PostgreSQL and synchronously replicates committed records.
  if(promotion){
    const {execFileSync}=await import("node:child_process");
    execFileSync("bash",[promotion],{stdio:"inherit",timeout:60_000});
    switchPrimary();
    let ready=false;
    for(let i=0;i<30&&!ready;i++){
      try{ready=(await fetch(b.baseUrl+"/v1/runtime/ready")).ok;}catch{}
      if(!ready)await new Promise(resolve=>setTimeout(resolve,250));
    }
    assert.ok(ready,"existing replica reconnected to promoted database");
    assert.equal((await b.db.prepare("SELECT pg_is_in_recovery() AS standby").first()).standby,false);
    assert.equal((await act(a,"GET",path,undefined,200)).status,"verified");
  }
  await a.close();a=null;
  const receipt=await act(b,"GET","/v1/audit/receipts/"+final.receiptId,undefined,200);
  const {signature,publicKey,signer,alg,httpStatus,...body}=receipt;
  assert.equal(ServiceSigner.verify(DOMAIN_RECEIPT,body,publicKey,signature),true);
  const rows=(await b.db.prepare("SELECT * FROM audit_events WHERE tenant_id=? ORDER BY seq").bind(tenant.tenantId).all()).results;
  let head=GENESIS;
  rows.forEach((row,seq)=>{const event=rowToEvent(row);assert.equal(row.seq,seq);assert.equal(event.previousHash,head);head=sha256(head+canonical({type:event.eventType,body:eventBody(event)}));assert.equal(event.eventHash,head);});
  assert.equal(head,body.auditHead.eventHash);
  await assert.rejects(b.db.prepare("UPDATE audit_events SET event_hash=? WHERE tenant_id=?").bind("tampered",tenant.tenantId).run(),/immutable|append.only/i);
  await act(b,"POST",path+"/dispatch",{grant},409);
  const mismatch=await propose(b,{...op,resource:{...op.resource,version:"v4"}},"mismatch",201);
  const mismatchPath="/v1/executions/"+mismatch.executionId;
  const exact=await approve(b,"GET",mismatchPath,undefined,200);
  await approve(b,"POST",mismatchPath+"/approve",{decision:"approve",requestHash:mismatch.requestHash,policyHash:exact.policyHash},200);
  const badGrant=(await act(b,"POST",mismatchPath+"/grant",{},200)).grant;
  const blocked=await act(b,"POST",mismatchPath+"/dispatch",{grant:badGrant},200);assert.equal(blocked.status,"unverified");assert.equal(count(),1);
  const denied=await propose(b,{...op,resource:{...op.resource,version:"v3"}},"denied",201);
  const deniedPath="/v1/executions/"+denied.executionId;
  const deniedState=await approve(b,"GET",deniedPath,undefined,200);
  await approve(b,"POST",deniedPath+"/approve",{decision:"reject",requestHash:denied.requestHash,policyHash:deniedState.policyHash},200);
  await act(b,"POST",deniedPath+"/grant",{},409);assert.equal(count(),1);
});
