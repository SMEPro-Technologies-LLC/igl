// Dedicated ID-ME.AI deployment. No acceptance IDs, provider URL overrides,
// admin routes, sandbox authentication or client-supplied tenant claims.
import {DurableObject} from "cloudflare:workers";
import {createCommercial} from "../../gateway/commercial.mjs";
import {cookie,read,redirect,database,StoreHook} from "./store-shared.mjs";
import {loadSigner,sha256,randomToken,safeEqual} from "../../platform/api/src/lib/crypto.js";
import {E,ApiError,json,problem,uuid,nowIso} from "../../platform/api/src/lib/http.js";
import {createTenant,issueKey} from "../../platform/api/src/admin.js";
import {newConsent} from "../../platform/api/src/lib/projection.js";
import {authenticate} from "../../platform/api/src/lib/auth.js";
import {appendAudit,issueReceipt} from "../../platform/api/src/lib/audit.js";
import api from "../../platform/api/src/index.js";
import {FINIX_VERSION,finixBase} from "../../platform/ops/src/finix.js";
import {onRequestGet} from "../../platform/site/functions/store.js";
import platform from "../../platform/api/schema.sql";
import execution from "../../gateway/schema.sql";
import billing from "../../gateway/commercial.sql";
import page from "../../platform/site/store.html";
import script from "./store-client.txt";
import {legal,checkout} from "./store-pages.mjs";

const origin="https://id-me.ai",base=origin+"/store",callback=base+"/callback";
const terms=base+"/terms?v=20261226",privacy=base+"/privacy?v=20261226";
const locked=()=>json({detail:"Checkout is temporarily unavailable. Contact support@smeprotech.com."},503);
const html=(body,type="text/html")=>new Response(body,{headers:{"content-type":type+"; charset=utf-8",
  "cache-control":"no-store","referrer-policy":"no-referrer","x-frame-options":"DENY","x-content-type-options":"nosniff",
  "content-security-policy":"base-uri 'none'; object-src 'none'; frame-ancestors 'none'; script-src 'self' https://js.finix.com https://*.finix.com"}});
const githubHeaders={accept:"application/json","user-agent":"IGL-IDME"};

const outbound=(url,opts)=>fetch(url,{redirect:"error",...opts,signal:AbortSignal.timeout(10000)});
const configured=e=>Boolean(e.FINIX_USERNAME&&e.FINIX_PASSWORD&&/^AP[A-Za-z0-9]+$/.test(e.FINIX_APPLICATION_ID)&&/^MU[A-Za-z0-9]+$/.test(e.FINIX_MERCHANT_ID));
const loginReady=e=>Boolean(e.GH_CLIENT_ID&&e.GH_CLIENT_SECRET);
const sessionKey=r=>"session:"+sha256(read(r,"idme"));
const readonly=new Set(["/store","/store/","/store/login","/store/callback","/store/ready"]);
export default {
  async fetch(request,env){
    const url=new URL(request.url),p=url.pathname,m=request.method;
    if(url.origin!==origin)return new Response(null,{status:404});
    if(m==="GET"&&p==="/store/client.js")return html(script,"text/javascript");
    if(m==="GET"&&["/store/terms","/store/privacy"].includes(p))return html(legal(p));
    if(m==="GET"&&p==="/store.html")return Response.redirect(base,302);
    const hook=p==="/store/finix",user=p==="/store/session",work=p.startsWith("/store/v1/");
    if(!((m==="GET"&&readonly.has(p))||(m==="POST"&&(hook||user))||(work&&["GET","POST","PATCH"].includes(m))))
      return new Response(null,{status:404});
    if(user&&(request.headers.get("origin")!==origin||request.headers.get("content-type")!=="application/json"))return new Response(null,{status:403});
    if(m!=="GET"){
      const max=user?4096:1000000;
      if(Number(request.headers.get("content-length"))>max)return new Response(null,{status:413});
      if(!request.headers.has("content-length")&&request.body){
        const reader=request.clone().body.getReader();let count=0;
        for(;;){const chunk=await reader.read();if(chunk.done)break;count+=chunk.value.byteLength;
          if(count>max){reader.cancel();return new Response(null,{status:413});}}
      }
      if(hook&&Number(request.headers.get("content-length"))<=32&&["","{}"].includes((await request.clone().text()).trim()))return json({reachable:true});
    }
    const response=await env.STORE.get(env.STORE.idFromName("production-v1")).fetch(request);
    const headers=new Headers(response.headers);
    headers.set("cache-control","private, no-store");
    headers.set("referrer-policy","no-referrer");
    headers.set("x-content-type-options","nosniff");
    return new Response(response.body,{status:response.status,headers});
  }
};
export class LiveStore extends DurableObject{
  constructor(ctx,env){
    super(ctx,env);
    this.storage=ctx.storage;
    this.db=database(this.storage.sql);
    this.tail=Promise.resolve();
    this.client={FINIX_ENV:"live",FINIX_USERNAME:env.FINIX_USERNAME,FINIX_PASSWORD:env.FINIX_PASSWORD};
    this.hooks=new StoreHook(this.storage,env,finixBase(this.client),base+"/finix","ID-ME.AI monthly subscriptions");
    ctx.blockConcurrencyWhile(async()=>{
      if(!await this.storage.get("schema-v1")){
        this.storage.transactionSync(()=>{
          for(const sql of [platform,execution,billing])this.storage.sql.exec(sql);
          this.storage.sql.exec("CREATE TABLE IF NOT EXISTS store_usage (tenant TEXT, month TEXT, n INTEGER, PRIMARY KEY(tenant,month))");
          this.storage.sql.exec("CREATE TABLE IF NOT EXISTS store_sessions (id TEXT PRIMARY KEY, claims TEXT, expires INTEGER)");
        });
        await this.storage.put("schema-v1",true);
      }
      this.signer=await loadSigner({SIGNER_ID:"igl-store-live"},this.db);
    });
  }
  async fetch(request){
    const result=this.tail.then(()=>this.handle(request));
    this.tail=result.then(()=>{},()=>{});
    try{return await result;}catch(err){return problem(err instanceof ApiError?err:{status:500},uuid(),new URL(request.url).pathname);}
  }
  async login(r,u){
    const {GH_CLIENT_ID:client_id,GH_CLIENT_SECRET:client_secret}=this.env;
    if(!loginReady(this.env))return locked();
    if(u.pathname==="/store/login"){
      const plan=u.searchParams.get("plan");
      if(!["account","developer","business"].includes(plan))throw E.badRequest("Select a plan.");
      const nonce=randomToken(32)+"."+plan,state=sha256(nonce);
      const params=new URLSearchParams({client_id,redirect_uri:callback,state,scope:"user:email",
        code_challenge:Buffer.from(sha256(nonce+"-pkce"),"hex").toString("base64url"),code_challenge_method:"S256"});
      return redirect("https://github.com/login/oauth/authorize?"+params,cookie("idme-nonce",nonce,600));
    }
    const nonce=read(r,"idme-nonce"),code=u.searchParams.get("code");
    if(!/^[A-Za-z0-9_-]{43}\.(account|developer|business)$/.test(nonce)||!code||!safeEqual(sha256(nonce),u.searchParams.get("state")||""))throw E.unauthorized();
    const res=await outbound("https://github.com/login/oauth/access_token",{method:"POST",headers:githubHeaders,
      body:new URLSearchParams({client_id,client_secret,code,redirect_uri:callback,code_verifier:nonce+"-pkce"})});
    const data=await res.json();
    if(!res.ok||data.scope!=="user:email"||!data.access_token)throw E.unauthorized();
    const headers={...githubHeaders,authorization:"Bearer "+data.access_token};
    const who=await outbound("https://api.github.com/user",{headers});
    const emails=await outbound("https://api.github.com/user/emails",{headers});
    if(!who.ok||!emails.ok)throw E.unauthorized();
    const id=(await who.json()).id,email=(await emails.json()).find(x=>x.primary&&x.verified)?.email;
    if(!Number.isSafeInteger(id)||!email)throw E.forbidden("Verify your primary GitHub email first.");
    const sid=randomToken(32),now=Math.floor(Date.now()/1000),exp=now+3600;
    const claims={iss:"https://github.com",sub:String(id),email,exp};
    this.storage.sql.exec("DELETE FROM store_sessions WHERE expires<=? OR id=?",now,sessionKey(r));
    this.storage.sql.exec("INSERT INTO store_sessions VALUES (?,?,?)","session:"+sha256(sid),JSON.stringify(claims),exp);
    const response=redirect("/store?plan="+nonce.split(".")[1],cookie("idme",sid,3600));
    response.headers.append("set-cookie",cookie("idme-nonce","",0));
    return response;
  }
  async provision(name,email){
    if(name.length>120)throw E.unprocessable("Workspace name too long");
    const db=this.db,env={IGL_ENV:"production"},tenantId=await createTenant(db,env,{name,settings:{commercial:true,contact:email}});
    const identityId=uuid(),actor={identityId,organizationId:null,roleIds:[]};
    await db.prepare("INSERT INTO identities (id,tenant_id,type,display_name,aliases,external_ids,attributes,status,sensitivity,provenance,created_at) VALUES (?,?,'person',?,'[]','{}','{}','active','internal',?,?)")
      .bind(identityId,tenantId,name,JSON.stringify({createdAt:nowIso(),createdBy:actor,sources:[],policyDecisionIds:[]}),nowIso()).run();
    const c=newConsent(tenantId,identityId,"identity-introduction",actor,"Workspace owner introduction at signup");
    await db.prepare("INSERT INTO consents (id,tenant_id,identity_id,purpose,granted_by,scope,jurisdictions,status,granted_at) VALUES (?,?,?,?,?,?,'[]','active',?)")
      .bind(c.id,tenantId,identityId,c.purpose,JSON.stringify(actor),c.scope,c.grantedAt).run();
    const key=await issueKey(db,env,{tenantId,identityId,scopes:["igl.read"],label:"Workspace session",jurisdiction:"US"});
    await appendAudit(db,tenantId,{eventType:"tenant.created",actor,resource:{type:"tenant",id:tenantId},action:"tenant.create",requestId:uuid(),details:{commercial:true}});
    return {tenantId,identityId,clientId:key.id};
  }
  async buyer(email,first_name,last_name){
    const client=this.client;
    const result=await outbound(finixBase(client)+"/identities",{method:"POST",headers:{"content-type":"application/json","finix-version":FINIX_VERSION,
      authorization:"Basic "+btoa(client.FINIX_USERNAME+":"+client.FINIX_PASSWORD)},
      body:JSON.stringify({entity:{email,first_name,last_name},identity_roles:["BUYER"]})});
    if(!result.ok)throw E.conflict("Unable to confirm the billing identity.");
    return result.json();
  }
  async workspace(r,u,env){
    const url=new URL(u);url.pathname=url.pathname.slice("/store".length);
    if(!/^\/v1\/[A-Za-z0-9_/-]+$/.test(url.pathname)||url.pathname==="/v1/mcp")throw E.notFound();
    const request=new Request(url,r),db=this.db,signer=this.signer;
    const principal=await authenticate({request,env,db,signer,route:{scopes:[],keyHeader:true},url});
    const tenant=principal.tenantId;
    const commercial=createCommercial({env,db,signer,transaction:fn=>this.storage.transaction(()=>fn())});
    await commercial.check(tenant);
    const now=Date.now();
    const term=await db.prepare("SELECT plan_json,start_at FROM commercial_terms WHERE tenant_id=? AND status='active' AND start_at<=? AND end_at>? ORDER BY start_at DESC LIMIT 1").bind(tenant,now,now).first();
    if(!term)throw E.forbidden();
    this.admit(tenant,term);
    return api.fetch(request,env,this.ctx);
  }
  admit(tenant,term){
    const allowed=JSON.parse(term.plan_json).monthlyAdmissions;
    const admitted=this.storage.sql.exec("INSERT INTO store_usage VALUES(?,?,1) ON CONFLICT(tenant,month) DO UPDATE SET n=n+1 WHERE n<? RETURNING n",tenant,String(term.start_at),allowed).toArray();
    if(!admitted.length)throw E.tooMany(3600);
  }

  // No file bytes, operator names or filing authority cross this boundary.
  // The receipt only attests to a customer's submitted fingerprint comparison.
  async saveCheck(tenant,identityId,term,check){
    const {record,file,approved}=check;
    if(![record,file,approved].every(x=>typeof x==="string"&&/^[0-9a-f]{64}$/.test(x)))
      throw E.unprocessable("Select a WellReporter record and filing.");
    if(file!==approved)throw E.conflict("This file does not match the supplied approval.");
    const key="studio:v1:"+sha256(JSON.stringify([tenant,identityId,record,file]));
    const previous=await this.storage.get(key);
    if(previous)return previous;
    return this.storage.transaction(async txn=>{
      this.admit(tenant,term);
      const actor={identityId,organizationId:null,roleIds:[]};
      const action="studio.wellreporter.record_comparison";
      await appendAudit(this.db,tenant,{actor,eventType:action,action,resource:{type:"file",id:file},
        details:{record,approved},requestId:uuid()});
      const receipt=await issueReceipt(this.db,this.signer,tenant,{actor,
        authorityDecision:{action,tenantId:tenant,decision:"allow",source:"customer-supplied fingerprints",
          file,approved,record,filingAuthorized:false},
        policiesEvaluated:["active-workspace","matching-fingerprints"],evidenceIds:[record,file]});
      await txn.put(key,receipt);
      return receipt;
    });
  }
  async handle(request){
    const u=new URL(request.url),p=u.pathname,e=this.env;
    const env={IGL_ENV:"production",IGL_COMMERCIAL_MODE:"managed",DB:this.db,RUNTIME_STANDALONE:true,RUNTIME_SIGNER:this.signer,RUNTIME_LOCAL_ISSUER:base};
    if(p.startsWith("/store/v1/"))return this.workspace(request,u,env);
    if(["/store/login","/store/callback"].includes(p))return this.login(request,u);
    const webhook=p==="/store/finix";
    // Only the operator-set deployment switch permits initial registration.
    // A webhook probe is answered above and never enters this queue.
    let hook=null;
    if(configured(e)){
      if(!webhook&&e.REGISTER_WEBHOOK==="yes"&&!await this.storage.get("hook")){
        try{hook=await this.hooks.hook();}catch{hook=null;}
      }else hook=await this.hooks.configuredHook();
    }
    const enabled=!!(e.OPEN_CHECKOUT==="yes"&&hook&&loginReady(e));
    if(p==="/store/ready")return json({login:loginReady(e),finix:configured(e),webhook:!!hook,checkout:enabled,
      check:this.hooks.webhookCache?.reason||(hook?"verified":await this.storage.get("hook-pending")?"review":"configuration")});
    if(p==="/store"||p==="/store/"){
      if(!enabled&&u.searchParams.get("plan")!=="account"){
        const pricing=await onRequestGet({request,next:async()=>new Response(page)});
        return html((await pricing.text()).replace('href="/#account">User Center','href="/store/login?plan=account">My account'));
      }
      return html(checkout(page,terms,privacy));
    }
    if(!configured(e))return locked();
    const stored=hook||await this.storage.get("hook");
    if(!stored?.key)return locked();
    const session=async()=>{
      const s=await this.db.prepare("SELECT claims FROM store_sessions WHERE id=? AND expires>?").bind(sessionKey(request),Date.now()/1000).first();
      if(!s)throw E.unauthorized();
      return {mode:"github-live",claims:JSON.parse(s.claims)};
    };
    if(!webhook){
      await session();
      if((await request.clone().json().catch(()=>null))?.action==="logout"){
        this.storage.sql.exec("DELETE FROM store_sessions WHERE id=?",sessionKey(request));
        return json({signedOut:true},200,{"set-cookie":cookie("idme","",0)});
      }
    }
    const liveStore={enabled,session,privacy,saveCheck:this.saveCheck.bind(this),buyer:this.buyer.bind(this),provision:this.provision.bind(this),
      finix:{client:this.client,application:e.FINIX_APPLICATION_ID,merchant:e.FINIX_MERCHANT_ID,terms}};
    const runtime=createCommercial({env:{...env,IGL_STOREFRONT:"live",FINIX_WEBHOOK_SIGNING_KEY:stored.key},
      liveStore,db:this.db,signer:this.signer,transaction:fn=>this.storage.transaction(()=>fn())});
    const req=webhook?new Request(origin+"/v1/store/finix",request):request;
    return runtime.storefront(req,(_key,fn)=>fn());
  }
}
