import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {createServer} from "node:http";
import {ServiceSigner,DOMAIN_RECEIPT} from "../platform/api/src/lib/crypto.js";
import {startRuntime} from "../deploy/standalone/server.mjs";

const source=process.env.IGL_WELLREPORTER_SOURCE_DIR;
test("IGL governs actual WellReporter native outbox release (isolated synthetic data)",{skip:!source},async t=>{
  const {createFixture,p5,period,reportId}=await import(pathToFileURL(join(source,"tests/igl-staging-fixture.mjs")).href);
  const dir=mkdtempSync(join(tmpdir(),"igl-native-wr-")), dbPath=join(dir,"runtime.sqlite");
  const env={IGL_ENV:"sandbox",RATE_BURST:"100000"};
  const signer=ServiceSigner.generate("igl-native-wellreporter");
  Object.assign(env,{SIGNER_ID:signer.id,SIGNING_KEY_PEM:signer.toPem()});
  const proof=async who=>({verified:true,level:2,verified_at:new Date().toISOString(),evidence_ref:"synthetic-proof:"+who});
  const launch=()=>startRuntime({env,dbPath,port:0,test:true,proof});
  let rt=await launch();
  t.after(async()=>{await rt?.close();rmSync(dir,{recursive:true,force:true});});
  async function call(method,path,body,key,tenant,expected,headers={}){
    const r=await fetch(rt.baseUrl+path,{method,headers:{"content-type":"application/json",...(key?{authorization:"Bearer "+key,"x-igl-tenant-id":tenant}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
    const out=await r.json();assert.equal(r.status,expected,method+" "+path+": "+JSON.stringify(out));return out;
  }
  const tenant=await call("POST","/sandbox/signup",{organization:"Synthetic WellReporter",email:"fixture@example.invalid"},null,null,201);
  const admin=(m,p,b,s)=>call(m,p,b,tenant.apiKey,tenant.tenantId,s);
  const supervisor=await admin("POST","/v1/identities",{type:"person",displayName:"Synthetic supervisor"},201);
  const agent=await admin("POST","/v1/identities",{type:"system",displayName:"Reporting agent"},201);
  const actorKey=await admin("POST","/admin/keys",{identityId:agent.id,scopes:["igl.execute","igl.read"]},201);
  const approverKey=await admin("POST","/admin/keys",{identityId:supervisor.id,scopes:["igl.execute","igl.read"]},201);
  const action="production_report.release",connectorId="wellreporter-outbox";
  await admin("POST","/v1/policies",{name:"Native outbox supervisor approval",version:"1",status:"active",effect:"conditional",rule:{actions:[action],resourceTypes:["production_report"],approvals:[{authorityType:"supervisor",identityId:supervisor.id,count:1}]}},201);
  const native=await createFixture({tenantId:tenant.tenantId,connectorId,signerId:rt.signer.id,publicKey:rt.signer.pub()});
  const server=createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const r=await native.fetch(new Request("http://localhost"+req.url,{method:req.method,headers:req.headers,body:chunks.length?Buffer.concat(chunks):undefined}));
      res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()));
    }catch{res.writeHead(500);res.end();}
  });
  t.after(async()=>{if(server.listening)await new Promise(resolve=>server.close(resolve));native.close();});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const baseUrl="http://127.0.0.1:"+server.address().port;
  const dimensions={data_classes:["test"],action_types:["filing"],subject_regions:["US-TX"],org_regions:["US-TX"],destination_regions:["US-TX"],sectors:["energy"]};
  Object.assign(env,{WR_WRITE:native.env.IGL_WRITE_TOKEN,WR_READ:native.env.IGL_READ_TOKEN,IGL_CONNECTORS_FILE:join(dir,"connectors.json"),IGL_CATALOG_FILE:join(dir,"catalog.json")});
  writeFileSync(env.IGL_CONNECTORS_FILE,JSON.stringify([{id:connectorId,tenantId:tenant.tenantId,action,resourceType:"production_report",dimensions,parameters:{operatorId:{type:"string",required:true,maxLength:80},period:{type:"string",required:true,maxLength:7}},submitUrl:baseUrl+"/igl/v1/release",verifyUrl:baseUrl+"/igl/v1/verify",credentialEnv:"WR_WRITE",verifyCredentialEnv:"WR_READ",requiresSignedInvocation:true}]));
  writeFileSync(env.IGL_CATALOG_FILE,JSON.stringify({version:"synthetic-outbox",entries:[{id:"test",regulator:"synthetic",jurisdiction:"US-TX",instrument:"fixture",version:"1",reviewed_on:new Date().toISOString(),triggers:dimensions,policy:{effect:"allow",min_assurance:2,required_scopes:["report:release"]}}]}));
  await rt.close();rt=await launch();
  const d=await admin("POST","/v1/delegations",{principalId:tenant.identityId,agentId:agent.id,connectorId,action,resourceType:"production_report",resourceId:reportId,scopes:["report:release"],expiresAt:new Date(Date.now()+3600_000).toISOString()},201);
  const op={delegationId:d.delegationId,connectorId,action,resource:{type:"production_report",id:reportId,version:native.version},parameters:{operatorId:p5,period}};
  const act=(m,p,b,s,h)=>call(m,p,b,actorKey.apiKey,tenant.tenantId,s,h);
  const approve=(m,p,b,s)=>call(m,p,b,approverKey.apiKey,tenant.tenantId,s);
  async function authorize(operation,idem){
    const e=await act("POST","/v1/executions",operation,201,{"idempotency-key":idem});
    const path="/v1/executions/"+e.executionId;assert.equal(e.status,"awaiting_approval");
    await act("POST",path+"/grant",{},409);
    const current=await approve("GET",path,undefined,200),approval={decision:"approve",requestHash:e.requestHash,policyHash:current.policyHash};
    await act("POST",path+"/approve",approval,403);
    await approve("POST",path+"/approve",{...approval,requestHash:"altered"},409);
    await approve("POST",path+"/approve",approval,200);
    const grant=(await act("POST",path+"/grant",{},200)).grant;
    return {path,grant};
  }
  // Even a valid IGL approval cannot substitute for the native approval.
  let a=await authorize(op,"missing-native");
  assert.equal((await act("POST",a.path+"/dispatch",{grant:a.grant},200)).status,"unverified");
  assert.equal(native.count(),0);
  await native.approve();
  a=await authorize({...op,resource:{...op.resource,version:native.badVersion}},"scope-mismatch");
  assert.equal((await act("POST",a.path+"/dispatch",{grant:a.grant},200)).status,"unverified");
  assert.equal(native.count(),0);
  a=await authorize(op,"exact-release");
  const final=await act("POST",a.path+"/dispatch",{grant:a.grant},200);assert.equal(final.status,"verified");
  assert.equal(native.count(),1);assert.equal(native.native().status,"approved");assert.equal(native.native().receipt,null);
  const receipt=await act("GET","/v1/audit/receipts/"+final.receiptId,undefined,200);
  const {signature,publicKey,signer:signerId,alg,...body}=receipt;
  assert.equal(ServiceSigner.verify(DOMAIN_RECEIPT,body,publicKey,signature),true);
  await act("POST",a.path+"/dispatch",{grant:a.grant},409);assert.equal(native.count(),1);
});
