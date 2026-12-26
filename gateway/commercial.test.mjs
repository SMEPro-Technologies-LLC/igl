import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createPublicKey,createHmac} from "node:crypto";
import {createServer} from "node:http";
import {ServiceSigner,sha256} from "../platform/api/src/lib/crypto.js";
import {startRuntime} from "../deploy/standalone/server.mjs";
import {verifyLicense,LICENSE_DOMAIN} from "./commercial.mjs";

const bootstrap="commercial-test-bootstrap-not-a-secret";
const proof=async who=>({verified:true,level:2,verified_at:new Date().toISOString(),evidence_ref:"synthetic:"+who});
async function call(rt,method,path,body,key,tenant,status,headers={}){
  const r=await fetch(rt.baseUrl+path,{method,headers:{"content-type":"application/json",...(key?{authorization:"Bearer "+key,"x-igl-tenant-id":tenant}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const result=await r.json();assert.equal(r.status,status,method+" "+path+" "+JSON.stringify(result));return result;
}
const init=rt=>call(rt,"POST","/admin/bootstrap",{name:"Commercial test platform"},null,null,201,{"x-igl-bootstrap":bootstrap});
const provision=(rt,platform,body,idem,status=201)=>call(rt,"POST","/v1/commercial/provision",body,platform.apiKey,platform.tenantId,status,{"idempotency-key":idem});
const as=(rt,p,t,m,path,b,status)=>call(rt,m,path,b,p.apiKey,t,status);
const settle=(rt,p,t,i,ref,status=200)=>as(rt,p,t,"POST","/v1/commercial/invoices/"+i.invoiceId+"/settle",{eventRef:ref,amountMinor:i.amountMinor,currency:i.currency},status);

for(const storage of ["sqlite",...(process.env.IGL_COMMERCIAL_TEST_POSTGRES_URL?["postgres"]:[])])test("commercial tenant lifecycle enforces paid admission, suspension, isolation, and independently verified usage ("+storage+")",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-commercial-")),dbPath=join(dir,"runtime.sqlite");
  const env={IGL_ENV:"sandbox",IGL_COMMERCIAL_MODE:"managed",BOOTSTRAP_TOKEN:bootstrap,RATE_BURST:"100000",WR_WRITE:"write-fixture",WR_READ:"read-fixture"};
  if(storage==="postgres"){const key=ServiceSigner.generate("commercial-postgres-test");Object.assign(env,{IGL_STORAGE:"postgres",IGL_POSTGRES_URL:process.env.IGL_COMMERCIAL_TEST_POSTGRES_URL,IGL_POSTGRES_MIGRATE:"1",SIGNER_ID:key.id,SIGNING_KEY_PEM:key.toPem()});}
  const launch=()=>startRuntime({env,dbPath,port:0,test:true,proof});
  let rt=await launch();
  t.after(async()=>{await rt?.close();rmSync(dir,{recursive:true,force:true});});
  const platform=await init(rt),body={name:"Operator",customerRef:"synthetic-customer-A",planId:"developer"};
  const a=await provision(rt,platform,body,"create-a");
  assert.equal(a.billing.amountMinor,9900);
  const replay=await provision(rt,platform,body,"create-a",200);assert.equal(replay.tenantId,a.tenantId);assert.equal(replay.apiKey,undefined);
  await provision(rt,platform,{...body,name:"changed"},"create-a",409);
  await provision(rt,platform,body,"different",409);
  await as(rt,platform,platform.tenantId,"POST","/admin/tenants",{name:"bypass"},403);
  const b=await provision(rt,platform,{name:"Other",customerRef:"synthetic-other",planId:"sandbox"},"create-b");
  await as(rt,a,b.tenantId,"GET","/v1/commercial/account",undefined,403);
  await as(rt,a,a.tenantId,"POST","/v1/commercial/invoices/"+a.billing.invoiceId+"/settle",{eventRef:"fabricated",amountMinor:9900,currency:"USD"},403);
  const finance=(m,p,body,s)=>as(rt,platform,a.tenantId,m,p,body,s);
  await finance("POST","/v1/commercial/invoices/"+a.billing.invoiceId+"/settle",{eventRef:"bad",amountMinor:1,currency:"USD"},422);
  const admin=(m,p,body,s)=>as(rt,a,a.tenantId,m,p,body,s);
  assert.equal((await admin("GET","/v1/commercial/account",undefined,200)).effective,null);
  const principal=await admin("POST","/v1/identities",{type:"person",displayName:"Fixture customer"},201);
  const agent=await admin("POST","/v1/identities",{type:"system",displayName:"Fixture agent"},201);
  const actor=await admin("POST","/admin/keys",{identityId:agent.id,scopes:["igl.execute","igl.read"]},201);
  await admin("POST","/v1/policies",{name:"Fixture allow",version:"1",status:"active",effect:"allow",rule:{actions:["report.submit"],resourceTypes:["report"]}},201);
  let calls=0;const applied=new Map();
  const server=createServer(async(req,res)=>{res.setHeader("content-type","application/json");if(req.method==="POST"){let body="";for await(const part of req)body+=part;const e=JSON.parse(body);calls++;applied.set(e.executionId,{status:"applied",executionId:e.executionId,tenantId:e.tenantId,requestHash:e.requestHash,resource:e.operation.resource,evidenceRef:"fixture:"+e.executionId});res.end(JSON.stringify({accepted:true}));}else res.end(JSON.stringify(applied.get(new URL(req.url,"http://localhost").searchParams.get("executionId"))??{status:"unknown"}));});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const dimensions={data_classes:["test"],action_types:["filing"],subject_regions:["US-TX"],org_regions:["US-TX"],destination_regions:["US-TX"],sectors:["energy"]};
  const origin="http://127.0.0.1:"+server.address().port;
  const relayIdentity=await as(rt,platform,platform.tenantId,"POST","/v1/identities",{type:"system",displayName:"Synthetic payment relay"},201);
  const relaySecret="fixture-only-relay-secret-never-use-elsewhere";
  env.IGL_BILLING_RELAY_SECRET_FILE=join(dir,"relay-secret");writeFileSync(env.IGL_BILLING_RELAY_SECRET_FILE,relaySecret,{mode:0o600});env.IGL_BILLING_RELAY_ACTOR_ID=relayIdentity.id;
  env.IGL_CONNECTORS_FILE=join(dir,"connectors.json");env.IGL_CATALOG_FILE=join(dir,"catalog.json");
  writeFileSync(env.IGL_CONNECTORS_FILE,JSON.stringify([{id:"fixture",tenantId:a.tenantId,action:"report.submit",resourceType:"report",dimensions,parameters:{},submitUrl:origin+"/submit",verifyUrl:origin+"/verify",credentialEnv:"WR_WRITE",verifyCredentialEnv:"WR_READ",requiresSignedInvocation:true}]));
  writeFileSync(env.IGL_CATALOG_FILE,JSON.stringify({version:"commercial-test",entries:[{id:"test",regulator:"synthetic",jurisdiction:"US-TX",instrument:"fixture",version:"1",reviewed_on:new Date().toISOString(),triggers:dimensions,policy:{effect:"allow",min_assurance:2,required_scopes:["report:submit"]}}]}));
  await rt.close();rt=await launch();
  const delegation=await admin("POST","/v1/delegations",{principalId:principal.id,agentId:agent.id,connectorId:"fixture",action:"report.submit",resourceType:"report",resourceId:"report-1",scopes:["report:submit"],expiresAt:new Date(Date.now()+3600_000).toISOString()},201);
  const op={delegationId:delegation.delegationId,connectorId:"fixture",action:"report.submit",resource:{type:"report",id:"report-1",version:"v1"},parameters:{}};
  const go=(m,p,b,s,h)=>call(rt,m,p,b,actor.apiKey,a.tenantId,s,h);
  const propose=async idem=>"/v1/executions/"+(await go("POST","/v1/executions",op,201,{"idempotency-key":idem})).executionId;
  const path=await propose("pending-billing");
  await go("POST",path+"/grant",{},403);assert.equal(calls,0);
  const event={tenantId:a.tenantId,invoiceId:a.billing.invoiceId,kind:"paid",eventRef:"bank-fixture-1",amountMinor:9900,currency:"USD"};
  const relay=async (body,tenant,valid,status)=>{
    const raw=JSON.stringify(body),ts=String(Math.floor(Date.now()/1000)),signature=createHmac("sha256",relaySecret).update(ts+"\n"+raw).digest("hex");
    const response=await fetch(rt.baseUrl+"/v1/commercial/billing-events",{method:"POST",headers:{"content-type":"application/json","x-igl-tenant-id":tenant,"x-igl-billing-timestamp":ts,"x-igl-billing-signature":valid?signature:"0".repeat(64)},body:raw});
    const out=await response.json();assert.equal(response.status,status,JSON.stringify(out));return out;
  };
  await relay(event,a.tenantId,false,401);
  await relay(event,b.tenantId,true,403);
  await relay(event,a.tenantId,true,200);
  assert.equal((await relay(event,a.tenantId,true,200)).replayed,true);
  assert.equal((await settle(rt,platform,a.tenantId,a.billing,"bank-fixture-1")).replayed,true);
  await finance("POST","/v1/commercial/invoices/"+a.billing.invoiceId+"/settle",{eventRef:"bank-fixture-1",amountMinor:1,currency:"USD"},409);
  const grant=(await go("POST",path+"/grant",{},200)).grant;
  await finance("POST","/v1/commercial/state",{state:"suspended"},200);
  await go("POST",path+"/dispatch",{grant},403);assert.equal(calls,0);
  assert.equal((await go("GET",path,undefined,200)).status,"ready");
  await finance("POST","/v1/commercial/state",{state:"active"},200);
  assert.equal((await go("POST",path+"/dispatch",{grant},200)).status,"verified");assert.equal(calls,1);
  await go("POST",path+"/dispatch",{grant},409);
  assert.deepEqual((await admin("GET","/v1/commercial/account",undefined,200)).usage,{period:new Date().toISOString().slice(0,7),admitted:1,verified:1});
  const term=await rt.db.prepare("SELECT plan_json FROM commercial_terms WHERE tenant_id=? AND status='active'").bind(a.tenantId).first();
  // Lower capacity only in this isolated fixture to test the quota without 1,000 connector calls.
  await rt.db.prepare("UPDATE commercial_terms SET plan_json=? WHERE tenant_id=? AND status='active'").bind(JSON.stringify({...JSON.parse(term.plan_json),monthlyAdmissions:1}),a.tenantId).run();
  const capped=await propose("over-capacity"),cappedGrant=(await go("POST",capped+"/grant",{},200)).grant;
  await go("POST",capped+"/dispatch",{grant:cappedGrant},429);assert.equal(calls,1);assert.equal((await go("GET",capped,undefined,200)).status,"ready");
  const renewal=await finance("POST","/v1/commercial/renew",{planId:"business"},201);assert.equal(renewal.billing.amountMinor,49900);assert.equal(renewal.billing.startAt,a.billing.endAt);
  await finance("POST","/v1/commercial/invoices/"+a.billing.invoiceId+"/reverse",{eventRef:"refund-fixture",amountMinor:9900,currency:"USD"},200);
  await go("POST",(await propose("reversed"))+"/grant",{},403);
  assert.equal(calls,1);assert.equal((await admin("GET","/v1/commercial/account",undefined,200)).usage.verified,1);
  await assert.rejects(rt.db.prepare("DELETE FROM commercial_billing_events").run(),/immutable/);
});

test("private license is independently signed, bound to installation, expiring and renewable",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-license-"));
  const issuer=ServiceSigner.generate("issuer-test"),customerSigner=ServiceSigner.generate("private-runtime");
  const issuerFile=join(dir,"issuer.pem"),publicFile=join(dir,"issuer.pub");
  writeFileSync(issuerFile,issuer.toPem(),{mode:0o600});
  writeFileSync(publicFile,createPublicKey(issuer.toPem()).export({type:"spki",format:"pem"}));
  const env={IGL_ENV:"sandbox",BOOTSTRAP_TOKEN:bootstrap,RATE_BURST:"100000",IGL_COMMERCIAL_MODE:"managed",IGL_LICENSE_SIGNING_KEY_FILE:issuerFile,IGL_LICENSE_ISSUER_ID:issuer.id};
  const hosted=await startRuntime({env,dbPath:join(dir,"hosted.sqlite"),port:0,test:true});
  const privateRt=await startRuntime({env:{IGL_ENV:"sandbox",BOOTSTRAP_TOKEN:bootstrap,RATE_BURST:"100000",IGL_COMMERCIAL_MODE:"licensed",IGL_LICENSE_ISSUER_PUBLIC_KEY_FILE:publicFile,IGL_LICENSE_ISSUER_ID:issuer.id,IGL_DEPLOYMENT_ID:"dedicated-fixture",SIGNER_ID:customerSigner.id,SIGNING_KEY_PEM:customerSigner.toPem()},dbPath:join(dir,"private.sqlite"),port:0,test:true});
  t.after(async()=>{await privateRt.close();await hosted.close();rmSync(dir,{recursive:true,force:true});});
  const p=await init(hosted),p2=await init(privateRt);
  const buyer=await provision(hosted,p,{name:"Private customer",customerRef:"private-fixture",planId:"enterprise-private"},"private");
  const fp=sha256(customerSigner.pub()),reg={deploymentId:"dedicated-fixture",fingerprint:fp};
  const control=(m,path,b,status)=>as(hosted,p,buyer.tenantId,m,path,b,status);
  await control("POST","/v1/commercial/deployments",reg,403);
  await settle(hosted,p,buyer.tenantId,buyer.billing,"invoice-fixture");
  await control("POST","/v1/commercial/deployments",reg,201);
  const url="/v1/commercial/deployments/dedicated-fixture/license",license=await control("POST",url,{},201);
  const pins={issuerId:issuer.id,issuerPublicKey:issuer.pub(),deploymentId:"dedicated-fixture",fingerprint:fp};
  assert.ok(verifyLicense(license,pins));assert.equal(verifyLicense(license,{...pins,fingerprint:"0".repeat(64)}),null);
  assert.equal(verifyLicense(license,{...pins,now:license.claims.expiresAt}),null);
  await provision(privateRt,p2,{name:"Private",license:{...license,claims:{...license.claims,monthlyAdmissions:999999}}},"tamper",403);
  const local=await provision(privateRt,p2,{name:"Private",license},"valid");
  assert.equal((await as(privateRt,local,local.tenantId,"GET","/v1/commercial/account",undefined,200)).effective.planId,"enterprise-private");
  await provision(privateRt,p2,{name:"Duplicate",license},"second",409);
  const older={...license,claims:{...license.claims,issuedAt:license.claims.issuedAt-1,expiresAt:license.claims.expiresAt-1}};
  older.signature=issuer.sign(LICENSE_DOMAIN,older.claims);
  await as(privateRt,p2,local.tenantId,"POST","/v1/commercial/license",{license:older},409);
  await new Promise(resolve=>setTimeout(resolve,5));
  const fresh=await control("POST",url,{},201);
  await as(privateRt,p2,local.tenantId,"POST","/v1/commercial/license",{license:fresh},200);
  await control("POST","/v1/commercial/deployments/dedicated-fixture/revoke",{},200);
  await control("POST",url,{},404);
});

test("Finix sandbox checkout binds a single invoice to a verified debit and rejects replay across tenants", async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-finix-"));
  const env={IGL_ENV:"sandbox",IGL_COMMERCIAL_MODE:"managed",BOOTSTRAP_TOKEN:bootstrap,RATE_BURST:"100000",
    IGL_FINIX_CHECKOUT:"sandbox",FINIX_ENV:"sandbox",FINIX_USERNAME:"test-user",FINIX_PASSWORD:"fixture",
    FINIX_MERCHANT_ID:"MUtest",FINIX_APPLICATION_ID:"APtest",FINIX_TERMS_URL:"https://example.invalid/terms",
    FINIX_CHECKOUT_ORIGIN:"https://checkout.example.invalid"};
  const launch=overrides=>startRuntime({env:{...env,...overrides},dbPath:join(dir,"finix.sqlite"),port:0,test:true});
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  await assert.rejects(launch({FINIX_ENV:"live"}),/isolated managed sandbox/);
  await assert.rejects(launch({FINIX_BASE_URL:"https://example.invalid"}),/isolated managed sandbox/);
  const localFetch=globalThis.fetch;
  let link,created=0,attempt,transfer,reversals=[],lost=false;
  const links=new Map();
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    const u=new URL(url);
    if(u.hostname==="127.0.0.1")return localFetch(url,init);
    assert.equal(u.origin,"https://finix.sandbox-payments-api.com");
    assert.equal(init.redirect,"error");
    assert.equal(init.headers.authorization,"Basic "+btoa("test-user:fixture"));
    if(u.pathname==="/payment_links"){
      const body=JSON.parse(init.body);
      created++;
      if(lost)throw Error("uncertain external response");
      assert.equal(body.amount_details.total_amount,9900);
      assert.equal(body.is_multiple_use,false);
      assert.equal(body.payment_frequency,"ONE_TIME");
      link={...body,state:"ACTIVE",id:"payment_link_test"+created,application_id:"APtest",link_url:"https://checkout.example.invalid/pay"};
      links.set(link.id,link);return Response.json(link);
    }
    if(u.pathname.startsWith("/payment_links/"))return Response.json(links.get(u.pathname.split("/")[2]));
    if(u.pathname==="/transfer_attempts"){
      assert.equal(u.searchParams.get("entity_id"),link.id);
      return Response.json({_embedded:{transfer_attempts:[attempt]}});
    }
    if(u.pathname==="/transfers/TRfixture")return Response.json(transfer);
    if(u.pathname==="/transfers/TRfixture/reversals")return Response.json({_embedded:{transfers:reversals}});
    throw Error("Unexpected provider request");
  });
  let rt=await launch({});
  t.after(()=>rt.close());
  const p=await init(rt);
  const signup=ref=>provision(rt,p,{name:"Fixture",customerRef:ref,planId:"developer"},ref);
  const a=await signup("finix-a"),b=await signup("finix-b");
  const request=(who,invoice,action,status,body={})=>as(rt,who,who.tenantId,"POST","/v1/commercial/invoices/"+invoice.billing.invoiceId+"/finix/"+action,body,status);
  const check=status=>request(a,a,"verify",status);
  const detail=who=>as(rt,who,who.tenantId,"GET","/v1/commercial/account",undefined,200);
  await request(b,a,"checkout",404);
  await request(a,a,"checkout",422,{amountMinor:1});
  await check(404);
  assert.equal(created,0);
  assert.equal((await request(a,a,"checkout",200)).checkoutUrl,"https://checkout.example.invalid/pay");
  await rt.close();rt=await launch({});
  await request(a,a,"checkout",200);assert.equal(created,1);
  link.link_url="https://other.invalid/pay";await request(a,a,"checkout",409);
  link.link_url="https://checkout.example.invalid/pay";
  assert.equal((await check(202)).status,"pending");
  link.state="COMPLETED";
  attempt={state:"SUCCEEDED",entity_id:link.id,merchant_id:"MUtest",amount:9900,currency:"USD",transfer_id:"TRfixture"};
  transfer={type:"DEBIT",state:"SUCCEEDED",merchant:"MUtest",application:"APtest",amount:9900,currency:"USD",id:"TRfixture"};
  for(const [object,key,value] of [[link.tags,"invoice","other"],[attempt,"entity_id","different"],
    [transfer,"application","APanother"],[transfer,"merchant","MUelsewhere"],[transfer,"state","FAILED"],
    [transfer,"amount",1],[transfer,"currency","CAD"],[transfer,"type","REVERSAL"]]){
    const old=object[key];object[key]=value;await check(409);object[key]=old;
  }
  reversals=[{state:"SUCCEEDED"}];await check(409);reversals=[];
  assert.equal((await detail(a)).effective,null);
  assert.equal((await check(200)).status,"paid");await check(200);
  assert.equal((await detail(a)).effective.monthlyAdmissions,100000);
  await request(b,b,"checkout",200);
  link.state="COMPLETED";attempt.entity_id=link.id;
  await request(b,b,"verify",409);
  assert.equal((await detail(b)).effective,null);
  assert.equal((await rt.db.prepare("SELECT count(*) AS n FROM commercial_billing_events").first()).n,1);
  lost=true;const c=await signup("finix-c");
  await request(c,c,"checkout",502);await request(c,c,"checkout",409);
  assert.equal(created,3);
});
