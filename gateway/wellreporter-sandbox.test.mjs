import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ServiceSigner,canonical,sha256 } from "../platform/api/src/lib/crypto.js";
import { issueInvocation } from "./invocation.mjs";
import { startWellReporterSandbox } from "./wellreporter-sandbox.mjs";

test("synthetic WellReporter destination rejects unguided and altered calls; persisted filing and verification are independent",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-wellreporter-"));
  const signer=ServiceSigner.generate("fixture-igl"),wrong=ServiceSigner.generate("untrusted");
  const dbPath=join(dir,"destination.sqlite");
  const base={id:"november-fixture",version:"v3",operatorId:"synthetic-operator",period:"2026-11",leaseId:"lease-a",sourceLeaseIds:["lease-a","lease-a"]};
  const config={dbPath,tenantId:"tenant-fixture",connectorId:"wellreporter",signerId:signer.id,publicKey:signer.pub(),writeToken:"synthetic-write",readToken:"synthetic-read",reports:[base,{...base,version:"v4",sourceLeaseIds:["lease-b"]}]};
  let sandbox=await startWellReporterSandbox(config);
  t.after(async()=>{await sandbox.close();rmSync(dir,{recursive:true,force:true});});
  async function envelope(id="execution-a",overrides={},issuer=signer,now=Date.now()){
    const operation={delegationId:"delegation-a",connectorId:"wellreporter",action:"production_report.submit",resource:{type:"production_report",id:base.id,version:base.version},parameters:{operatorId:base.operatorId,period:base.period},...overrides};
    const e={executionId:id,tenantId:config.tenantId,requestHash:sha256(canonical(operation)),operation};
    e.authorization=await issueInvocation(issuer,e,{policyHash:sha256("policy"),grantId:"grant-"+id,receiptId:"receipt-"+id,expiresAt:now+15_000},now);
    return e;
  }
  async function submit(e,status,token=config.writeToken,id){
    e=await e;id??=e.executionId;
    const r=await fetch(sandbox.baseUrl+"/submit",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json","idempotency-key":id},body:JSON.stringify(e)});
    const b=await r.json();assert.equal(r.status,status,JSON.stringify(b));return b;
  }
  async function verify(id,token=config.readToken,status=200){
    const r=await fetch(sandbox.baseUrl+"/verify?executionId="+id,{headers:{authorization:"Bearer "+token}});const body=await r.json();assert.equal(r.status,status);return body;
  }
  function count(){const d=new DatabaseSync(dbPath,{readOnly:true});try{return d.prepare("SELECT count(*) AS n FROM sandbox_submissions").get().n;}finally{d.close();}}
  const e=await envelope();
  await submit(e,401,config.readToken);await submit({...e,authorization:undefined},403);
  await submit(envelope("wrong-signer",{},wrong),403);
  await submit(envelope("expired",{},signer,Date.now()-16_000),403);
  await submit(envelope("future",{},signer,Date.now()+1_000),403);
  await submit({...e,tenantId:"foreign"},403);
  await submit({...e,operation:{...e.operation,resource:{...e.operation.resource,version:"v99"}}},403);
  await submit(e,403,config.writeToken,"wrong-idempotency-key");
  await submit(envelope("period",{parameters:{operatorId:base.operatorId,period:"2026-12"}}),409);
  await submit(envelope("unknown-version",{resource:{...e.operation.resource,version:"v99"}}),409);
  await submit(envelope("mismatched-lease",{resource:{...e.operation.resource,version:"v4"}}),409);
  assert.equal(count(),0);assert.deepEqual(await verify(e.executionId),{status:"unknown"});
  await submit(e,200);await submit(e,200);assert.equal(count(),1);
  const observed=await verify(e.executionId);
  assert.equal(observed.status,"applied");assert.equal(observed.requestHash,e.requestHash);assert.deepEqual(observed.resource,e.operation.resource);
  await verify(e.executionId,config.writeToken,401);
  await sandbox.close();
  await assert.rejects(startWellReporterSandbox({...config,reports:[{...base,sourceLeaseIds:["lease-b"]}]}),/version content changed/);
  sandbox=await startWellReporterSandbox(config);
  assert.deepEqual(await verify(e.executionId),observed);
  await submit(envelope(),200);assert.equal(count(),1);
  await submit(envelope("duplicate"),409);assert.deepEqual(await verify("duplicate"),{status:"unknown"});assert.equal(count(),1);
});

test("synthetic WellReporter staging serves TLS, verifies signed writes and isolates read credentials",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {readFileSync}=await import("node:fs");
  const {request}=await import("node:https");
  const dir=mkdtempSync(join(tmpdir(),"igl-wellreporter-tls-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cert=join(dir,"cert.pem"),key=join(dir,"key.pem");
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1","-keyout",key,"-out",cert],{stdio:"ignore"});
  const signer=ServiceSigner.generate("staging-tls");
  const report={id:"tls-fixture",version:"v1",operatorId:"synthetic",period:"2026-11",leaseId:"a",sourceLeaseIds:["a"]};
  const cfg={dbPath:join(dir,"db.sqlite"),tenantId:"staging",connectorId:"wellreporter",signerId:signer.id,publicKey:signer.pub(),writeToken:"synthetic-write-secret",readToken:"synthetic-read-secret",reports:[report]};
  await assert.rejects(startWellReporterSandbox({...cfg,host:"0.0.0.0"}),/requires TLS/);
  const ca=readFileSync(cert),sandbox=await startWellReporterSandbox({...cfg,tls:{cert:ca,key:readFileSync(key)}});
  t.after(()=>sandbox.close());
  const operation={delegationId:"d",connectorId:cfg.connectorId,action:"production_report.submit",resource:{type:"production_report",id:report.id,version:report.version},parameters:{operatorId:report.operatorId,period:report.period}};
  const envelope={executionId:"tls-execution",tenantId:cfg.tenantId,requestHash:sha256(canonical(operation)),operation};
  envelope.authorization=await issueInvocation(signer,envelope,{policyHash:sha256("policy"),grantId:"grant",receiptId:"receipt",expiresAt:Date.now()+15000});
  const send=(method,path,token,body,trust=ca)=>new Promise((resolve,reject)=>{
    const req=request(sandbox.baseUrl+path,{method,ca:trust,headers:{authorization:"Bearer "+token,"content-type":"application/json","idempotency-key":envelope.executionId}},res=>{
      const chunks=[];res.on("data",c=>chunks.push(c));res.on("end",()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))}));
    });req.on("error",reject);req.end(body===undefined?undefined:JSON.stringify(body));
  });
  await assert.rejects(send("GET","/verify?executionId=tls-execution",cfg.readToken,undefined,Buffer.alloc(0)));
  assert.equal((await send("POST","/submit",cfg.writeToken,{...envelope,authorization:null})).status,403);
  assert.equal((await send("POST","/submit",cfg.readToken,envelope)).status,401);
  assert.equal((await send("POST","/submit",cfg.writeToken,envelope)).status,200);
  const observed=await send("GET","/verify?executionId=tls-execution",cfg.readToken);
  assert.equal(observed.body.status,"applied");assert.equal(observed.body.requestHash,envelope.requestHash);
  assert.equal((await send("GET","/verify?executionId=tls-execution",cfg.writeToken)).status,401);
});
