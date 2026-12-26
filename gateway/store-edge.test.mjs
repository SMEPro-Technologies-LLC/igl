// Run the same Worker handler on Node 24, substituting only the platform
// bindings, the GitHub provider and Finix. No network or account credentials.
import {registerHooks} from "node:module";
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
const project=process.cwd();
registerHooks({
 resolve(specifier,context,next){
  if(specifier==="cloudflare:workers")return {url:"data:text/javascript,export class DurableObject{constructor(ctx,env){this.env=env;this.ctx=ctx}}",shortCircuit:true};
  if(specifier==="./store-client.txt")return{url:pathToFileURL(project+"/platform/site/store.js").href,shortCircuit:true};
  return next(specifier,context);
 },
 load(url,ctx,next){
  if(/\.(sql|html)$/.test(url)||url.endsWith("/platform/site/store.js"))return {shortCircuit:true,format:"module",source:"export default "+JSON.stringify(readFileSync(new URL(url),"utf8"))};
  return next(url,ctx)
 }
});
const {default:worker,StoreTest}=await import(pathToFileURL(project+"/deploy/standalone/store-edge.mjs"));
const db=new DatabaseSync(':memory:');
const kv=new Map();
const storage={sql:{exec(query,...params){
 if(query.includes("CREATE TABLE"))return db.exec(query);
 const st=db.prepare(query),args=/\?\d+/.test(query)?[Object.fromEntries(params.map((v,i)=>["?"+(i+1),v]))]:params;
 if(st.columns().length)return {toArray:()=>st.all(...args),one:()=>st.get(...args)};
 const r=st.run(...args);return {toArray:()=>[],rowsWritten:r.changes};
}},get:k=>kv.get(k),put:(k,v)=>kv.set(k,v),delete:k=>kv.delete(k),transactionSync:f=>f(),transaction:async f=>{db.exec("BEGIN");try{const r=await f();db.exec("COMMIT");return r}catch(e){db.exec("ROLLBACK");throw e}}};
let ready;
const env={TEST:{get:()=>state,idFromName:n=>n},GH_CLIENT_ID:"fixture",GH_CLIENT_SECRET:"fixture",GH_TEST_ID:"25",FINIX_APPLICATION_ID:"APfixture",FINIX_MERCHANT_ID:"MUfixture",FINIX_USERNAME:"test",FINIX_PASSWORD:"fixture",IGL_STORE_TEST_EMAIL:"fixture@example.invalid"};
const state=new StoreTest({storage,blockConcurrencyWhile:f=>ready=f()},env);await ready;
const origin="https://igl-store-acceptance.morning-cake-9876.workers.dev";
let s,hookCount=0,posts=0,transfer,lookup=0;
const registered={id:"WHfixture",application:"APfixture",url:origin+"/v1/store/finix",enabled:true,
  secret_signing_key:null,enabled_events:[{entity:"transfer",types:["updated","created"]}]};
let registeredResponse=registered,blockedLedger="subscriptions";
globalThis.fetch=async(url,opts)=>{
 const u=new URL(url),path=u.pathname;
 if(u.hostname==="github.com")return Response.json({access_token:"fixture",scope:""});
 if(u.hostname==="api.github.com")return Response.json({id:25});
 assert.equal(u.hostname,"finix.sandbox-payments-api.com");
 const body=opts.body&&JSON.parse(opts.body);
 if(path==="/webhooks/WHfixture"){
  assert.equal(opts.method,"GET");lookup++;return Response.json(registeredResponse);
 }
 if(path==="/webhooks"){hookCount++;return Response.json({id:"WHfixture",application:"APfixture",enabled:true,secret_signing_key:"fixture",...body});}
 if(path==="/identities/IDfixture")return Response.json({id:"IDfixture",entity:{email:env.IGL_STORE_TEST_EMAIL,first_name:"Test",last_name:"Buyer"},updated_at:new Date(Date.now()-60000).toISOString()});
 if(path==="/identities")return Response.json({id:"IDfixture"});
 if(path==="/payment_instruments")return Response.json({type:"PAYMENT_CARD",identity:"IDfixture",id:"PIfixture",enabled:true,application:"APfixture"});
 if((path==="/transfers"||path==="/subscriptions")&&!opts.method){
  assert.equal(u.searchParams.get("buyer_identity_id"),"IDfixture");
  const key=path.slice(1);
  if(blockedLedger==="permission")return Response.json({}, {status:403});
  if(key==="transfers"&&blockedLedger!==key)return Response.json({
    page:{limit:100,next_cursor:null},_links:{self:{href:blockedLedger==="wrong-filter"?url+"OTHER":url}}});
  return Response.json({_embedded:{[key]:blockedLedger===key?[{id:"existing"}]:[]}});
 }
 if(path==="/subscriptions"){
  if(blockedLedger)return Response.json({}, {status:403});
  assert.equal(body.total_billing_intervals,1);assert.equal(body.amount,9900);posts++;
  const now=new Date().toISOString();
  transfer={id:"TRfixture",merchant:"MUfixture",application:"APfixture",amount:9900,currency:"USD",source:"PIfixture",type:"DEBIT",state:"SUCCEEDED",created_at:now,tags:{subscription_id:"subscription_fixture"}};
  s={...body,id:"subscription_fixture",state:"ACTIVE",first_charge_at:now,application_id:"APfixture"};return Response.json(s);
 }
 if(path.startsWith("/subscriptions/"))return Response.json(s);
 if(path.endsWith("/reversals"))return Response.json({page:{limit:100,next_cursor:null},_links:{self:{href:url}}});
 if(path==="/transfers/TRfixture")return Response.json(transfer);
 throw Error(path);
};
async function req(path,opts={},code=200){const res=await worker.fetch(new Request(origin+path,opts),env);if(res.status!==code)throw Error(path+" "+res.status+" "+await res.text());return res}
await req("/api/store",{method:"POST",headers:{origin,"content-type":"application/json"},body:"{}"},401);
await req("/api/store",{method:"POST",headers:{origin:"https://other.invalid","content-type":"application/json"},body:"{}"},403);
await req("/callback?code=fixture&state=invalid",{},401);
for(const body of ["","{}"]){
  const probe=await req("/v1/store/finix",{method:"POST",body});
  assert.deepEqual(await probe.json(),{reachable:true});
}
await req("/v1/store/finix",{method:"POST",body:'{"entity":"transfer"}'},503);
assert.equal(hookCount,0);
const sign=await req("/api/store?plan=developer",{},303);
const loginState=new URL(sign.headers.get("location")).searchParams.get("state");
const login=await req("/callback?code=fixture&state="+loginState,{headers:{cookie:sign.headers.get("set-cookie")}},303);
const headers={origin,"content-type":"application/json",cookie:login.headers.get("set-cookie")};
const call=async (action,fields={},code)=>await (await req("/api/store",{headers,body:JSON.stringify({action,...fields}),method:"POST"},code)).json();
assert.equal((await call("status")).state,"new");
await req("/evidence",{},401);
const first=await call("signup",{planId:"developer",organization:"Acceptance fixture"});
await call("workspace",{},403);
await req("/evidence",{headers},404);
const order={token:"TKfixture",amountMinor:9900,consent:true,testCycles:1,planId:"developer",termsUrl:first.termsUrl};
// Simulate an unresolved order without creating a second test buyer.
const resume={...order};delete resume.token;delete resume.planId;
await call("resume",resume,409);
await call("subscribe",order,409);
assert.ok(!(await call("status")).review.resume);
db.prepare("UPDATE commercial_store SET consent_at=?").run(Date.now()-360000);
for(const why of ["permission","subscriptions","transfers","wrong-filter"]){
  blockedLedger=why;
  assert.ok(!(await call("status")).review.resume);
  await call("resume",resume,409);
}
blockedLedger=null;
assert.ok(!(await call("status")).review.resume);
db.prepare("UPDATE commercial_store_attempt SET revision='initial',denied=0").run();
await call("resume",resume,409);
db.prepare("UPDATE commercial_store_attempt SET denied=1").run();
assert.equal((await call("status")).review.resume,true);
await call("resume",{...resume,amountMinor:1},409);
assert.equal(posts,0);
assert.equal((await call("resume",resume)).state,"pending");
await call("resume",resume,409);
await call("subscribe",order,409);
assert.equal(hookCount,1);assert.equal(posts,1);
const raw=JSON.stringify({entity:"transfer",_embedded:{transfers:[{id:"TRfixture"}]}});
const ts=Math.floor(Date.now()/1000);
const sig=createHmac("sha256","fixture").update(ts+":"+raw).digest("hex");
await req("/v1/store/finix",{method:"POST",body:raw},401);
for(let i=0;i<2;i++)await req("/v1/store/finix",{method:"POST",body:raw,headers:{"finix-signature":"timestamp="+ts+", sig="+sig}});
assert.equal((await call("status")).active,true);
assert.ok((await call("workspace")).receiptId);
const evidence=await req("/evidence",{headers});
assert.match(evidence.headers.get("cache-control"),/no-store/);
const record=await evidence.json();
assert.equal(record.transfer_id,"TRfixture");assert.equal(record.subscription_id,"subscription_fixture");
assert.equal(record.amount_minor,9900);assert.equal(record.status,"paid");assert.equal(record.term,"active");
assert.ok(!record.buyer&&!record.instrument&&!record.key);
assert.equal(db.prepare("SELECT count(*) n FROM commercial_store_cycles").get().n,1);
// A verified endpoint must work after logout, even when GET redacts the signing key.
kv.delete("session");
for(const fields of [{id:"WHother"},{application:"APother"},{url:origin+"/wrong"},{enabled:false},
 {secret_signing_key:"other"},{enabled_events:[{entity:"transfer",types:["created"]}]}]){
  registeredResponse={...registered,...fields};state.hooks.webhookCache=null;
  assert.equal((await (await req("/ready")).json()).webhook,false);
  await req("/v1/store/finix",{method:"POST",body:raw},503);
}
registeredResponse=registered;state.hooks.webhookCache=null;
const check=await (await req("/ready")).json();
assert.equal(check.webhook,true);
assert.equal(JSON.stringify(check).includes("fixture"),false);
const notify=key=>({"finix-signature":"timestamp="+ts+", sig="+createHmac("sha256",key).update(ts+":"+raw).digest("hex")});
await req("/v1/store/finix",{method:"POST",body:raw,headers:notify("wrong")},401);
await req("/v1/store/finix",{method:"POST",body:raw,headers:notify("fixture")});
assert.equal(lookup,8);assert.equal(hookCount,1);assert.equal(posts,1);
assert.equal(db.prepare("SELECT count(*) n FROM commercial_store_cycles").get().n,1);
db.close();
console.log("PASS — Worker fixture: GitHub sign-in, one webhook, signup, exactly one $99 sandbox cycle, unsigned event refused, replay-safe signed payment and receipt.");
