import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign,createHmac} from "node:crypto";
import {verifyReceipt} from "../platform/api/src/lib/audit.js";
import {createContext,runInContext} from "node:vm";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {ServiceSigner} from "../platform/api/src/lib/crypto.js";
import {startRuntime} from "../deploy/standalone/server.mjs";
import {onRequestGet,onRequestPost} from "../platform/site/functions/api/store.js";
import {period,createStorefront} from "./storefront.mjs";

// Execute the deployed client script with a small DOM fixture. Keep the real
// Pages handler, runtime, signed identity and DB in the loop.
function storefrontClient(env,token){
  const html=readFileSync(new URL("../platform/site/store.html",import.meta.url),"utf8");
  const inputs=Object.fromEntries([...html.matchAll(/\sid="([^"]+)"/g)].map(([,id])=>[id,{hidden:true}]));
  inputs.signup.elements={organization:{value:"Workspace"}};
  let script,form;
  const document={getElementById:id=>inputs[id],querySelectorAll:()=>[],createElement:()=>({}),
    head:{append:node=>{script=node;}}};
  const window={Finix:{PaymentForm(id,mode,application,options){
    assert.equal(id,"payment-form");
    assert.equal(mode,"sandbox");
    assert.equal(application,env.FINIX_APPLICATION_ID);
    form=options;
  }}};
  const origin="https://preview.invalid";
  const ctx=createContext({window,document,URLSearchParams,location:{search:"?plan=developer"},
    clearTimeout:()=>{},setTimeout:()=>{},confirm:()=>true,
    fetch:(url,opts)=>onRequestPost({env,request:new Request(origin+url,{...opts,headers:{
      ...opts.headers,origin,"cf-access-jwt-assertion":token}})})});
  runInContext(readFileSync(new URL("../platform/site/store.js",import.meta.url),"utf8"),ctx);
  async function finish(){
    for(let n=0;n<300&&runInContext("busy",ctx);n++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(runInContext("busy",ctx),false);
    assert.equal(inputs.notice.textContent,"");
  }
  return {inputs,finish,async signup(){
    await finish();
    assert.equal(inputs.signup.hidden,false);
    inputs.signup.onsubmit({preventDefault(){}});
    await finish();
    assert.equal(inputs.agreement.hidden,false);
    assert.equal(script,undefined);
  },async subscribe(){
    inputs.consent.checked=true;
    inputs.consent.onchange();
    assert.equal(script.src,"https://js.finix.com/v/2/finix.js");
    script.onload();
    form.onSubmit(null,{data:{id:"TKfixture"}});
    await finish();
    assert.equal(inputs.open.hidden,true);
    assert.equal(inputs.refresh.hidden,false);
  }};
}

test("calendar billing recovers the anchor day after February",()=>{
  const jan=Date.UTC(2028,0,31),feb=Date.UTC(2028,1,29),mar=Date.UTC(2028,2,31);
  assert.deepEqual(period(jan,feb),{cycle:1,start:feb,end:mar});
  assert.equal(period(jan,mar-1).cycle,1);
  assert.equal(createStorefront({env:{}}),null);
  assert.throws(()=>createStorefront({env:{IGL_STOREFRONT:"live"}}));
});

for(const single of [false,true])test(single?"One test user, one USD 99 Finix sandbox cycle and no renewal":"Pages → Access → signup → Finix fixture → paid term → governed identity → renewal and reversal",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-store-"));
  const env={IGL_ENV:"sandbox",IGL_COMMERCIAL_MODE:"managed",IGL_FINIX_CHECKOUT:"sandbox",IGL_STOREFRONT:"sandbox",
    IGL_STORE_ACCESS_TEAM_DOMAIN:"fixture.cloudflareaccess.com",IGL_STORE_ACCESS_AUD:"store",FINIX_ENV:"sandbox",
    FINIX_USERNAME:"fixture",FINIX_PASSWORD:"fixture",FINIX_APPLICATION_ID:"APfixture",FINIX_MERCHANT_ID:"MUfixture",
    FINIX_TERMS_URL:"https://example.invalid/terms",FINIX_WEBHOOK_SIGNING_KEY:"fixture-webhook-signature-only-12345",
    IGL_STORE_RUNTIME_ORIGIN:"https://runtime.invalid",RATE_BURST:"100000"};
  if(single)Object.assign(env,{IGL_STORE_TEST_MODE:"one-cycle",IGL_STORE_TEST_EMAIL:"owner@example.invalid",
    IGL_STORE_ACCESS_TEAM_DOMAIN:"single-test.cloudflareaccess.com"});
  if(!single&&process.env.IGL_STORE_TEST_POSTGRES_URL){
    const key=ServiceSigner.generate("store-postgres-test");
    Object.assign(env,{IGL_STORAGE:"postgres",IGL_POSTGRES_URL:process.env.IGL_STORE_TEST_POSTGRES_URL,
      IGL_POSTGRES_MIGRATE:"1",SIGNER_ID:key.id,SIGNING_KEY_PEM:key.toPem()});
  }
  const launch=()=>startRuntime({env,dbPath:join(dir,"test.sqlite"),port:0,test:true});
  let rt=await launch();
  t.after(async()=>{await rt.close();rmSync(dir,{recursive:true,force:true});});
  const {publicKey,privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  const enc=o=>Buffer.from(JSON.stringify(o)).toString("base64url");
  function jwt(sub="owner",aud="store"){
    const unsigned=enc({alg:"RS256",kid:"one"})+"."+enc({sub,email:sub+"@example.invalid",aud:[aud],
      exp:Math.floor(Date.now()/1000)+600,iss:"https://"+env.IGL_STORE_ACCESS_TEAM_DOMAIN});
    return unsigned+"."+sign("RSA-SHA256",Buffer.from(unsigned),privateKey).toString("base64url");
  }
  const token=jwt(),real=globalThis.fetch;
  let subscription,posts=0,refunds=[],lost=false;
  const anchor=new Date(Date.now()-(single?10000:35*86400000)).toISOString();
  const first={id:"TRfirst",merchant:"MUfixture",application:"APfixture",amount:9900,currency:"USD",source:"PIbuyer",
    type:"DEBIT",state:"SUCCEEDED",created_at:anchor,tags:{subscription_id:"subscription_fixture"}};
  const renewal={...first,id:"TRrenewal",created_at:new Date(Date.now()-1000).toISOString()};
  const refund={...renewal,id:"TRrefund",type:"REVERSAL",parent_transfer:renewal.id};
  const debits=[first,renewal,refund,{...renewal,id:"TRduplicate"}];
  t.mock.method(globalThis,"fetch",async(input,opts={})=>{
    const u=new URL(input);
    if(u.origin===env.IGL_STORE_RUNTIME_ORIGIN)return real(rt.baseUrl+u.pathname,opts);
    if(u.hostname===env.IGL_STORE_ACCESS_TEAM_DOMAIN)return Response.json({keys:[{...publicKey.export({format:"jwk"}),kid:"one"}]});
    assert.equal(u.origin,"https://finix.sandbox-payments-api.com");
    assert.equal(opts.redirect,"error");
    const body=opts.body&&JSON.parse(opts.body);
    if(u.pathname==="/identities")return Response.json({id:"IDbuyer"});
    if(u.pathname==="/payment_instruments"){
      assert.deepEqual(body,{type:"TOKEN",identity:"IDbuyer",token:"TKfixture"});
      return Response.json({id:"PIbuyer",application:"APfixture",identity:"IDbuyer",enabled:true,type:"PAYMENT_CARD"});
    }
    if(u.pathname==="/subscriptions"){
      posts++;
      assert.equal(body.total_billing_intervals,single?1:undefined);
      assert.equal(body.subscription_details.send_receipt,false);
      if(lost)throw Error("uncertain");
      assert.equal(body.amount,9900);
      assert.equal(body.billing_interval,"MONTHLY");
      assert.equal(body.subscription_details.collection_method,"BILL_AUTOMATICALLY");
      subscription={...body,application_id:"APfixture",id:"subscription_fixture",state:"ACTIVE",first_charge_at:anchor};
      return Response.json(subscription);
    }
    if(u.pathname==="/subscriptions/subscription_fixture"){
      if(opts.method==="DELETE")subscription.state="CANCELED";
      return Response.json(subscription);
    }
    if(u.pathname.endsWith("/reversals"))return Response.json({_embedded:{transfers:refunds}});
    return Response.json(debits.find(d=>u.pathname==="/transfers/"+d.id));
  });
  const site="https://preview.invalid";
  const login=await onRequestGet({request:new Request(site+"/api/store?plan=developer")});
  assert.equal(login.headers.get("location"),site+"/store?plan=developer");
  async function call(body,expected=200,auth=token,origin=site){
    const request=new Request(site+"/api/store",{method:"POST",headers:{"content-type":"application/json",origin,
      "cf-access-jwt-assertion":auth},body:JSON.stringify(body)});
    const response=await onRequestPost({request,env});
    const result=await response.json();
    assert.equal(response.status,expected,JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result),/igl_test_|TKfixture|PIbuyer|apiKey/);
    return result;
  }
  async function notify(id,expected=200,offset=0,key=env.FINIX_WEBHOOK_SIGNING_KEY){
    const body=JSON.stringify({entity:"transfer",type:"updated",_embedded:{transfers:[{id,state:"SUCCEEDED"}]}});
    const ts=Math.floor(Date.now()/1000)+offset;
    const sig=createHmac("sha256",key).update(ts+":"+body).digest("hex");
    const res=await real(rt.baseUrl+"/v1/store/finix",{method:"POST",body,headers:{"Finix-Signature":"timestamp="+ts+", sig="+sig}});
    assert.equal(res.status,expected,await res.text());
  }
  const status={action:"status"},signup={action:"signup",organization:"Workspace",planId:"developer"};
  const order={...(single?{testCycles:1}:{}),action:"subscribe",planId:"developer",amountMinor:9900,termsUrl:env.FINIX_TERMS_URL,consent:true,token:"TKfixture"};
  await call(status,401,"");
  await call(status,401,jwt("owner","ops"));
  await call(status,403,token,"https://other.invalid");
  await call({...signup,email:"spoof@example.invalid"},422);
  if(single){
    await call({...signup,planId:"business"},422);
    await call(signup,403,jwt("someoneelse"));
  }
  const ui=storefrontClient(env,token);
  await ui.signup();
  assert.equal((await call(status)).state,"signup");
  await call(signup);
  await call({...order,consent:false},422);
  await call({...order,amountMinor:99},422);
  if(single){
    assert.match(ui.inputs.price.textContent,/one month with no renewal/);
    await call({...order,testCycles:undefined},422);
    await call({...order,testCycles:2},422);
    assert.equal(posts,0);
  }
  await ui.subscribe();
  assert.equal((await call(status)).active,false);
  await call(order,409);
  assert.equal(posts,1);
  await call({action:"workspace"},403);
  await notify(first.id,401,-400);
  await notify(first.id,401,0,"fake");
  if(single){
    subscription.total_billing_intervals=null;
    await notify(first.id,409);
    await call({action:"workspace"},403);
    subscription.total_billing_intervals=1;
    subscription.state="EXPIRED";
    await notify(first.id);
    await rt.close();rt=await launch();
    await notify(first.id);
    await call(order,409);
    await notify("TRduplicate",409);
    assert.equal(posts,1);
    assert.equal((await call(status)).active,true);
    await ui.inputs.refresh.onclick();
    await ui.finish();
    assert.equal(ui.inputs.cancel.hidden,true);
    assert.match(ui.inputs.detail.textContent,/No automatic renewal/);
    assert.ok((await call({action:"workspace"})).receiptId);
    return;
  }
  await notify(first.id);
  assert.equal((await call(status)).active,false); // previous paid period expired
  renewal.state="FAILED";
  await notify(renewal.id);
  renewal.state="SUCCEEDED";
  renewal.amount=1;
  await notify(renewal.id,409);
  renewal.amount=9900;
  assert.equal((await call(status)).active,false);
  await Promise.all([notify(renewal.id),notify(renewal.id)]);
  const active=await call(status);
  assert.equal(active.active,true);
  await notify("TRduplicate",409);
  await ui.inputs.refresh.onclick();
  await ui.finish();
  assert.equal(ui.inputs.open.hidden,false);
  await ui.inputs.open.onclick();
  await ui.finish();
  assert.match(ui.inputs.workspace.textContent,/Signed receipt [a-f0-9-]{36}/);
  const w=await call({action:"workspace"});
  assert.ok(w.identityId&&w.receiptId&&w.tenantId);
  const stored=await rt.db.prepare("SELECT body FROM receipts WHERE id=? AND tenant_id=?").bind(w.receiptId,w.tenantId).first();
  const receipt=JSON.parse(stored.body);
  assert.equal(receipt.publicKey,rt.signer.pub());
  assert.equal(verifyReceipt(ServiceSigner,receipt).ok,true);
  const other=jwt("other");
  assert.equal((await call(status,200,other)).state,"new");
  await call({action:"workspace"},404,other);
  await rt.close();rt=await launch();
  await notify(renewal.id);
  assert.equal((await call(status)).paidThrough,active.paidThrough);
  await ui.inputs.cancel.onclick();
  await ui.finish();
  assert.match(ui.inputs.detail.textContent,/Renewal canceled/);
  const stopped=await call({action:"cancel"});
  assert.equal(stopped.state,"canceled");
  assert.equal(stopped.active,true);
  refunds=[refund];
  await notify(refund.id);
  await notify(refund.id);
  assert.equal((await call(status)).active,false);
  await call({action:"workspace"},403);
  lost=true;
  await call(signup,200,other);
  await call(order,502,other);
  await call(order,409,other);
  assert.equal((await call(status,200,other)).state,"review");
  assert.equal(posts,2);
});
