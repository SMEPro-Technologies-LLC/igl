// Dedicated single-tester acceptance environment. No general runtime or admin endpoints.
import {DurableObject} from "cloudflare:workers";
import {createCommercial} from "../../gateway/commercial.mjs";
import {loadSigner,sha256,randomToken,safeEqual} from "../../platform/api/src/lib/crypto.js";
import {E,json,problem,uuid,ApiError} from "../../platform/api/src/lib/http.js";
import {FINIX_VERSION} from "../../platform/ops/src/finix.js";
import platform from "../../platform/api/schema.sql";
import execution from "../../gateway/schema.sql";
import billing from "../../gateway/commercial.sql";
import page from "../../platform/site/store.html";
import script from "./store-client.txt";

const origin="https://igl-store-acceptance.morning-cake-9876.workers.dev";
const callback=origin+"/callback";
const cookie=(name,value,seconds)=>"__Host-"+name+"="+value+"; SameSite=Lax; Path=/; Secure; HttpOnly; Max-Age="+seconds;
const read=(r,name)=>(r.headers.get("cookie")||"").split(/;\s*/).find(s=>s.startsWith("__Host-"+name+"="))?.split("=")[1]||"";
const redirect=(location,value)=>new Response(null,{status:303,headers:{location,"set-cookie":value,"cache-control":"no-store","referrer-policy":"no-referrer"}});
const unavailable=()=>json({detail:"Sandbox setup incomplete."},503);

function database(sql){
  return {
    // seedPurposes batches its inserts inside the existing signup transaction.
    async batch(statements){
      const results=[];
      for(const stmt of statements)results.push(await stmt.run());
      return results;
    },
    prepare(query){
    const make=(args=[])=>{
      const exec=()=>sql.exec(query,...args.map(v=>v??null));
      return {
        bind:(...values)=>make(values),
        first:async column=>{const [r]=exec().toArray();return r?(column?r[column]:r):null;},
        all:async()=>({success:true,results:exec().toArray()}),
        run:async()=>{exec().toArray();return {success:true,meta:{changes:sql.exec("SELECT changes() AS n").one().n}};}
      };
    };
    return make();
  }};
}

export default {
  async fetch(request,env){
    const u=new URL(request.url),p=u.pathname;
    if(u.origin!==origin)return new Response(null,{status:404});
    if(request.method==="GET"&&["/","/store","/store.js","/terms"].includes(p)){
      const terms="SMEPro Technologies | ID-ME.AI sandbox. One simulated USD 99 Developer billing cycle only. No renewal or real payment. Use test data only.";
      const preview=page.replace('href="/favicon.svg"','href="https://id-me.ai/favicon.svg"')
        .replace('src="/brand/','src="https://id-me.ai/brand/').replaceAll('href="/#','href="https://id-me.ai/#')
        .replace(/<article><h2>Business.*?<\/article>/,"")
        .replace("Cancel monthly renewal in My account.","Developer test limited to one month. No renewal.")
        .replace("repeat(3,1fr)","repeat(2,1fr)");
      return new Response(p==="/store.js"?script:p==="/terms"?terms:preview,{headers:{
        "content-type":(p==="/store.js"?"text/javascript":p==="/terms"?"text/plain":"text/html")+"; charset=utf-8",
        "cache-control":"no-store","referrer-policy":"no-referrer","x-frame-options":"DENY","x-content-type-options":"nosniff"}});
    }
    if(!["/api/store","/callback","/v1/store/finix","/ready","/evidence"].includes(p))return new Response(null,{status:404});
    if(request.method==="POST"&&p==="/api/store"&&(request.headers.get("origin")!==origin||
       request.headers.get("content-type")!=="application/json"))return new Response(null,{status:403});
    if(request.method==="POST"&&Number(request.headers.get("content-length"))>(p==="/api/store"?4096:1000000))
      return new Response(null,{status:413});
    // Finix probes the URL before issuing a signing key. Answer outside
    // the Durable Object queue, which may itself be waiting for registration.
    if(p==="/v1/store/finix"&&request.method==="POST"&&Number(request.headers.get("content-length"))<=32){
      const probe=(await request.clone().text()).trim();
      if(probe===""||probe==="{}")return json({reachable:true});
    }
    return env.TEST.get(env.TEST.idFromName("acceptance-v1")).fetch(request);
  }
};

export class StoreTest extends DurableObject {
  constructor(ctx,env){
    super(ctx,env);
    this.storage=ctx.storage;
    this.db=database(ctx.storage.sql);
    this.tail=Promise.resolve();
    ctx.blockConcurrencyWhile(async()=>{
      if(!await this.storage.get("schema-v1")){
        ctx.storage.transactionSync(()=>{for(const sql of [platform,execution,billing])ctx.storage.sql.exec(sql);});
        await this.storage.put("schema-v1",true);
      }
      // This isolated workspace has one reviewed, explicitly rejected request.
      // Migrate only reservations from before the authorization permission change.
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS commercial_store_recovery (tenant_id TEXT PRIMARY KEY,created_at INTEGER NOT NULL)");
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS commercial_store_attempt (tenant_id TEXT PRIMARY KEY,revision TEXT NOT NULL,denied INTEGER NOT NULL)");
      if(!await this.storage.get("attempt-v1")){
        ctx.storage.sql.exec(`INSERT OR IGNORE INTO commercial_store_attempt
          SELECT r.tenant_id,'initial',1 FROM commercial_store_recovery r
          JOIN commercial_store s ON s.tenant_id=r.tenant_id
          JOIN commercial_accounts a ON a.tenant_id=s.tenant_id
          WHERE a.customer_ref='store:single-test' AND s.state='review'
            AND s.subscription_id IS NULL AND r.created_at>s.consent_at`);
        await this.storage.put("attempt-v1",true);
      }
      this.signer=await loadSigner({SIGNER_ID:"igl-acceptance"},this.db);
    });
  }
  async login(request,url){
    const {GH_CLIENT_ID:client_id,GH_CLIENT_SECRET:client_secret,GH_TEST_ID}=this.env;
    if(!client_id||!client_secret||!GH_TEST_ID)return unavailable();
    if(url.pathname==="/api/store"){
      const nonce=randomToken(32),state=sha256(nonce);
      const challenge=Buffer.from(sha256("pkce"+nonce),"hex").toString("base64url");
      const params=new URLSearchParams({client_id,redirect_uri:callback,state,code_challenge:challenge,code_challenge_method:"S256",scope:""});
      return redirect("https://github.com/login/oauth/authorize?"+params,cookie("nonce",nonce,600));
    }
    const nonce=read(request,"nonce"),code=url.searchParams.get("code");
    if(!nonce||!code||!safeEqual(sha256(nonce),url.searchParams.get("state")||""))throw E.unauthorized();
    const headers={accept:"application/json","user-agent":"IGL-Sandbox"};
    const token=await fetch("https://github.com/login/oauth/access_token",{headers,method:"POST",redirect:"error",
      body:new URLSearchParams({client_id,client_secret,redirect_uri:callback,code,code_verifier:"pkce"+nonce})});
    const data=await token.json();
    if(!token.ok||!data.access_token||data.scope)throw E.unauthorized();
    const who=await fetch("https://api.github.com/user",{redirect:"error",headers:{...headers,authorization:"Bearer "+data.access_token}});
    if(!who.ok||String((await who.json()).id)!==GH_TEST_ID)throw E.forbidden("Restricted test.");
    const sid=randomToken(32);
    await this.storage.put("session",{hash:sha256(sid),exp:Math.floor(Date.now()/1000)+7200,sub:GH_TEST_ID});
    return redirect("/store?plan=developer",cookie("sid",sid,7200));
  }
  // Finix returns the signing key at creation. GET verifies the binding only.
  // Never fall back to creating a second webhook if the binding is invalid.
  async configuredHook(){
    const {id,key}=await this.storage.get("hook")||{};
    const {FINIX_USERNAME:user,FINIX_PASSWORD:pass,FINIX_APPLICATION_ID:app}=this.env;
    if(!key||!/^WH[a-zA-Z0-9]+$/.test(id)||!user||!pass||!app)return null;
    const cache=this.webhookCache;
    if(cache?.id===id&&cache.app===app&&cache.until>Date.now())return cache.hook;
    // Bound provider reads, including when /ready is polled during a failure.
    const fail=reason=>{this.webhookCache={id,app,hook:null,reason,until:Date.now()+15000};return null;};
    try{
      const res=await fetch("https://finix.sandbox-payments-api.com/webhooks/"+id,{
        method:"GET",redirect:"error",signal:AbortSignal.timeout(5000),
        headers:{"content-type":"application/json","finix-version":FINIX_VERSION,authorization:"Basic "+btoa(user+":"+pass)}});
      if(!res.ok)return fail("http_"+res.status);
      const wh=await res.json(),events=wh.enabled_events;
      if(wh.id!==id||wh.application!==app||wh.url!==origin+"/v1/store/finix")return fail("binding");
      if(wh.enabled!==true||wh.is_accepting_events===false)return fail("disabled");
      if(wh.secret_signing_key&&!safeEqual(key,wh.secret_signing_key))return fail("signing_key");
      if(!Array.isArray(events)||events.length!==1||events[0].entity!=="transfer"||
        !Array.isArray(events[0].types)||[...events[0].types].sort().join(",")!=="created,updated")return fail("events");
      const hook={id,key};
      this.webhookCache={id,app,hook,until:Date.now()+300000};
      return hook;
    }catch{return fail("unreachable");}
  }
  async hook(){
    const prior=await this.storage.get("hook");
    if(prior)return this.configuredHook();
    if(await this.storage.get("hook-pending"))throw E.conflict("Review webhook registration in Finix.");
    const {FINIX_USERNAME:user,FINIX_PASSWORD:pass,FINIX_APPLICATION_ID:app}=this.env;
    const url=origin+"/v1/store/finix";
    await this.storage.put("hook-pending",true);
    const response=await fetch("https://finix.sandbox-payments-api.com/webhooks",{method:"POST",redirect:"error",headers:{
      "content-type":"application/json","finix-version":FINIX_VERSION,authorization:"Basic "+btoa(user+":"+pass)},
      body:JSON.stringify({url,nickname:"IGL one-cycle acceptance",enabled_events:[{entity:"transfer",types:["created","updated"]}]})});
    if(!response.ok){
      if([400,401,403,422].includes(response.status))await this.storage.delete("hook-pending");
      throw E.conflict("Sandbox webhook rejected ("+response.status+").");
    }
    const wh=await response.json();
    if(wh.application!==app||wh.url!==url||!wh.secret_signing_key||!wh.id||wh.enabled===false)throw E.conflict("Review webhook registration.");
    const hook={id:wh.id,key:wh.secret_signing_key};
    await this.storage.put("hook",hook);
    await this.storage.delete("hook-pending");
    return this.configuredHook();
  }
  async fetch(request){
    const result=this.tail.then(()=>this.handle(request));
    this.tail=result.then(()=>{},()=>{});
    try{return await result;}catch(e){return problem(e instanceof ApiError?e:{status:500},uuid(),new URL(request.url).pathname);}
  }
  async handle(request){
    const url=new URL(request.url),p=url.pathname,e=this.env;
    const webhook=p==="/v1/store/finix";
    if(request.method==="GET"&&p==="/ready")return json({storage:"ready",login:!!(e.GH_CLIENT_ID&&e.GH_CLIENT_SECRET&&e.GH_TEST_ID),
      finix:!!(e.FINIX_USERNAME&&e.FINIX_PASSWORD&&e.FINIX_APPLICATION_ID&&e.FINIX_MERCHANT_ID),webhook:!!await this.configuredHook(),
      webhookCheck:this.webhookCache?.reason||(this.webhookCache?.hook?"verified":"configuration")});
    if(request.method==="GET"&&["/api/store","/callback"].includes(p))return this.login(request,url);
    const evidence=request.method==="GET"&&p==="/evidence";
    if(!evidence&&(request.method!=="POST"||!(webhook||p==="/api/store")))throw E.notFound();
    const session=await this.storage.get("session");
    if(!webhook&&(!session||!e.GH_TEST_ID||session.sub!==e.GH_TEST_ID||session.exp<=Date.now()/1000||
      !safeEqual(session.hash,sha256(read(request,"sid")))))throw E.unauthorized();
    if(evidence){
      // Retrospective payment evidence, never a reconstructed delivery log.
      // Only the signed transfer handler writes the store cycle. No provider calls.
      const event=await this.db.prepare(`SELECT c.transfer_id,s.subscription_id,c.cycle,
        e.occurred_at,i.id AS invoice_id,i.status,i.amount_minor,i.currency,t.status AS term
        FROM commercial_store_cycles c JOIN commercial_store s ON s.tenant_id=c.tenant_id
        JOIN commercial_accounts a ON a.tenant_id=s.tenant_id
        JOIN commercial_invoices i ON i.tenant_id=c.tenant_id AND i.id=c.invoice_id
        JOIN commercial_terms t ON t.tenant_id=c.tenant_id AND t.id=i.term_id
        JOIN commercial_billing_events e ON e.tenant_id=c.tenant_id AND e.invoice_id=i.id
        WHERE a.customer_ref='store:single-test' AND e.kind='paid' AND c.cycle=0
        AND s.application=? AND s.merchant=? AND e.event_ref='finix:sandbox:'||c.transfer_id`)
        .bind(e.FINIX_APPLICATION_ID,e.FINIX_MERCHANT_ID).first();
      if(!event)throw E.notFound("No matched sandbox payment.");
      return json({environment:"sandbox",source:"IGL billing ledger",...event,
        recordedAt:new Date(event.occurred_at).toISOString()},200,{"cache-control":"private, no-store"});
    }
    if(!e.FINIX_USERNAME||!e.FINIX_PASSWORD||!e.FINIX_APPLICATION_ID||!e.FINIX_MERCHANT_ID||!e.IGL_STORE_TEST_EMAIL)return unavailable();
    const hook=webhook?await this.configuredHook():await this.hook();
    if(!hook)return unavailable();
    const env={IGL_ENV:"sandbox",FINIX_ENV:"sandbox",IGL_FINIX_CHECKOUT:"sandbox",IGL_COMMERCIAL_MODE:"managed",IGL_STOREFRONT:"sandbox",
      IGL_STORE_TEST_MODE:"one-cycle",IGL_STORE_KEY_REVISION:"payment-authorizations",IGL_STORE_TEST_EMAIL:e.IGL_STORE_TEST_EMAIL,FINIX_TERMS_URL:origin+"/terms",
      FINIX_APPLICATION_ID:e.FINIX_APPLICATION_ID,FINIX_MERCHANT_ID:e.FINIX_MERCHANT_ID,FINIX_USERNAME:e.FINIX_USERNAME,FINIX_PASSWORD:e.FINIX_PASSWORD,
      FINIX_WEBHOOK_SIGNING_KEY:hook.key,DB:this.db,RUNTIME_STANDALONE:true,RUNTIME_SIGNER:this.signer,RUNTIME_LOCAL_ISSUER:origin};
    const runtime=createCommercial({env,db:this.db,signer:this.signer,transaction:fn=>this.storage.transaction(()=>fn()),
      testSession:async()=>({mode:"github-test",claims:{iss:"https://github.com",sub:session.sub,exp:session.exp,email:e.IGL_STORE_TEST_EMAIL}})});
    return runtime.storefront(request,(_key,fn)=>fn());
  }
}
