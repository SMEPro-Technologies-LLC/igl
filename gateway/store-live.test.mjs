// Run the same Worker handler on Node 24, substituting only the platform
// bindings, the GitHub provider and Finix. No network or account credentials.
import {registerHooks} from "node:module";
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
const project=process.cwd();
const tier=process.argv.includes("--developer")?"developer":"business";
const price=tier==="developer"?9900:49900;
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
const {default:worker,LiveStore}=await import(pathToFileURL(project+"/deploy/standalone/store-live.mjs"));
const db=new DatabaseSync(':memory:');
const kv=new Map();
const storage={sql:{exec(query,...params){
 if(query.includes("CREATE TABLE"))return db.exec(query);
 const st=db.prepare(query),args=/\?\d+/.test(query)?[Object.fromEntries(params.map((v,i)=>["?"+(i+1),v]))]:params;
 if(st.columns().length)return {toArray:()=>st.all(...args),one:()=>st.get(...args)};
 const r=st.run(...args);return {toArray:()=>[],rowsWritten:r.changes};
}},get:k=>kv.get(k),put:(k,v)=>kv.set(k,v),delete:k=>kv.delete(k),transactionSync:f=>f(),transaction:async f=>{db.exec("BEGIN");try{const r=await f(storage);db.exec("COMMIT");return r}catch(e){db.exec("ROLLBACK");throw e}}};
let ready;
const env={STORE:{get:()=>state,idFromName:n=>n},GH_CLIENT_ID:"fixture",GH_CLIENT_SECRET:"fixture",FINIX_APPLICATION_ID:"APfixture",FINIX_MERCHANT_ID:"MUfixture",FINIX_USERNAME:"test",FINIX_PASSWORD:"fixture"};
const state=new LiveStore({storage,blockConcurrencyWhile:f=>ready=f()},env);await ready;
const origin="https://id-me.ai",base=origin+"/store";
let calls=0,hook,sub,transfer,user=123,verified=true,hooks=0;
globalThis.fetch=async(url,opts)=>{
 const u=new URL(url),p=u.pathname;
 if(u.hostname==="github.com")return Response.json({access_token:"fake",scope:"user:email"});
 if(u.hostname==="api.github.com")return Response.json(p==="/user"?{id:user}:[{primary:true,verified,email:"user@example.invalid"}]);
 assert.equal(u.origin,"https://finix.live-payments-api.com");
 const body=opts.body&&JSON.parse(opts.body);
 if(p==="/webhooks"){
   hooks++;assert.equal(body.url,base+"/finix");
   hook={...body,id:"WHfixture",application:"APfixture",enabled:true};
   return Response.json({...hook,secret_signing_key:"fixture"});
 }
 if(p==="/webhooks/WHfixture")return Response.json(hook);
 if(p==="/identities"){assert.equal(body.entity.first_name,"Test");return Response.json({id:"IDfixture"});}
 if(p==="/payment_instruments")return Response.json({type:"PAYMENT_CARD",identity:"IDfixture",id:"PIfixture",enabled:true,application:"APfixture"});
 if(p==="/subscriptions"){
   calls++;assert.equal(body.total_billing_intervals,undefined);assert.equal(body.amount,price);
   assert.equal(body.billing_interval,"MONTHLY");
   const now=new Date().toISOString();
   transfer={id:"TRfixture",merchant:"MUfixture",application:"APfixture",amount:price,currency:"USD",source:"PIfixture",type:"DEBIT",state:"SUCCEEDED",created_at:now,tags:{subscription_id:"subscription_fixture"}};
   sub={...body,id:"subscription_fixture",state:"ACTIVE",first_charge_at:now,application_id:"APfixture"};return Response.json(sub);
 }
 if(p==="/subscriptions/subscription_fixture"){if(opts.method==="DELETE")sub.state="CANCELED";return Response.json(sub);}
 if(p.endsWith("/reversals"))return Response.json({page:{limit:100,next_cursor:null},_links:{self:{href:url}}});
 if(p==="/transfers/TRfixture")return Response.json(transfer);
 throw Error(p);
};
async function req(path,opts={},code=200){
 const h=new Headers(opts.headers);
 if(opts.body)h.set("content-length",Buffer.byteLength(opts.body));
 const response=await worker.fetch(new Request(base+path,{...opts,headers:h}),env);
 if(response.status!==code)throw Error(path+" expected "+code+" got "+response.status+" "+await response.text());
 return response;
}
const session=async(code=303)=>{
 const redirect=await req("/login?plan="+tier,{},303);
 const authorize=new URL(redirect.headers.get("location"));
 assert.equal(authorize.searchParams.get("redirect_uri"),base+"/callback");
 const r=await req("/callback?code=fixture&state="+authorize.searchParams.get("state"),{headers:{cookie:redirect.headers.get("set-cookie")}},code);
 return r.headers.get("set-cookie")?.split(";")[0];
};
const send=async(cookie,action,fields={},code=200)=>await (await req("/session",{method:"POST",headers:{origin,cookie,"content-type":"application/json"},body:JSON.stringify({action,...fields})},code)).json();
assert.match(await (await req("")).text(),/Request Developer/);
assert.equal(hooks,0);
env.REGISTER_WEBHOOK="yes";
assert.equal((await (await req("/ready")).json()).webhook,true);
assert.equal(hooks,1);
await req("/finix",{method:"POST",body:'{"entity":"transfer"}'},401);
await req("/callback?state=bad&code=fixture",{},401);
verified=false;await session(403);verified=true;
const owner=await session();
await send(owner,"signup",{planId:tier,organization:"Test"},403);
env.OPEN_CHECKOUT="yes";
const html=await (await req("")).text();
assert.match(html,/Choose Business/);assert.doesNotMatch(html,/Sandbox preview|test card|\/api\/store/);
assert.match(await (await req("/terms")).text(),/\$499/);
assert.match(await (await req("/privacy")).text(),/Finix/);
const plan=await send(owner,"signup",{planId:tier,organization:"Test"});
const data={token:"TKfixture",planId:tier,amountMinor:price,consent:true,firstName:"Test",lastName:"Buyer",termsUrl:plan.termsUrl,privacyUrl:plan.privacyUrl};
await send(owner,"subscribe",{...data,amountMinor:price===9900?49900:9900},422);
await send(owner,"subscribe",{...data,consent:false},422);assert.equal(calls,0);
assert.equal((await send(owner,"subscribe",data)).active,false);
await send(owner,"rotate",{},403);
const check={record:"b".repeat(64),file:"a".repeat(64),approved:"a".repeat(64)};
await send(owner,"studio",check,403);
await send(owner,"subscribe",data,409);assert.equal(calls,1);
const body=JSON.stringify({entity:"transfer",_embedded:{transfers:[{id:"TRfixture"}]}});
const timestamp=Math.floor(Date.now()/1000);
const sig=createHmac("sha256","fixture").update(timestamp+":"+body).digest("hex");
env.OPEN_CHECKOUT="no";
for(let n=0;n<2;n++)await req("/finix",{method:"POST",body,headers:{"finix-signature":"timestamp="+timestamp+",sig="+sig}});
assert.equal(db.prepare("SELECT event_ref FROM commercial_billing_events").get().event_ref,"finix:live:TRfixture");
assert.equal((await send(owner,"status")).active,true);
await send(owner,"studio",{...check,file:check.record},409);
await send(owner,"studio",{...check,tenantId:"other"},422);
await send(owner,"studio",{...check,record:"bad"},422);
const receipt=await send(owner,"studio",check);
const {verifyReceipt}=await import("../platform/api/src/lib/audit.js");
const {ServiceSigner}=await import("../platform/api/src/lib/crypto.js");
assert.equal(verifyReceipt(ServiceSigner,receipt).ok,true);
assert.equal(receipt.authorityDecision.filingAuthorized,false);
assert.deepEqual(await send(owner,"studio",check),receipt);
const key=await send(owner,"rotate");assert.match(key.apiKey,/^igl_live_/);
const auth={authorization:"Bearer "+key.apiKey,"x-igl-tenant-id":key.tenantId};
await req("/v1/identities/me?purpose=identity-introduction",{headers:auth});
await req("/v1/identities/me?purpose=identity-introduction",{headers:{...auth,"x-igl-tenant-id":"other"}},403);
user=124;const other=await session();
assert.equal((await send(other,"status")).state,"new");
await send(other,"rotate",{},404);await send(other,"studio",check,404);
assert.equal((await send(owner,"workspace")).tenantId,key.tenantId);
assert.equal((await send(owner,"cancel")).state,"canceled");
await send(owner,"rotate");
await req("/v1/identities/me?purpose=identity-introduction",{headers:auth},401);
db.prepare("UPDATE commercial_accounts SET state='suspended' WHERE tenant_id=?").run(key.tenantId);
await send(owner,"studio",check,403);
await send(owner,"logout");await send(owner,"status",{},401);
assert.equal(hooks,1);assert.equal(calls,1);
console.log("PASS: isolated production handler, verified OAuth, consent, monthly billing, webhook, entitlement, key rotation, cancellation and logout with stubs");
