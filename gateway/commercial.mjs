// Commercial control plane uses the existing tenant/key, authentication and audit primitives.
// Commercial entitlement is necessary for dispatch, never sufficient for governance.
import {readFileSync} from "node:fs";
import {createPublicKey,createHmac,timingSafeEqual} from "node:crypto";
import {authenticate,rateLimit,SCOPES} from "../platform/api/src/lib/auth.js";
import {createTenant,issueKey} from "../platform/api/src/admin.js";
import {appendAudit} from "../platform/api/src/lib/audit.js";
import {E,json,readJson,uuid} from "../platform/api/src/lib/http.js";
import {canonical,sha256,ServiceSigner} from "../platform/api/src/lib/crypto.js";

import { CATALOG } from "../platform/ops/src/billing.js";
import { createStorefront } from "./storefront.mjs";
import { configureFinix, finixInvoice } from "./finix.mjs";

export const LICENSE_DOMAIN="IGL-COMMERCIAL-LICENSE-v1:";
const DAY=86400000;
const plan=(id,amountMinor,interval,profile,monthlyAdmissions)=>Object.freeze({id,version:1,currency:"USD",amountMinor,interval,profile,monthlyAdmissions});
export const PLANS=Object.freeze([
  plan("sandbox",0,"month","sandbox",0),
  ...["developer","business"].map(id=>{
    const item=CATALOG.idme.plans.find(p=>p.tier===id);
    return Object.freeze({...plan(id,item.amount_cents,"month","managed",item.included.op),version:2});
  }),
  plan("enterprise-cloud",3000000,"year","managed",100000),
  plan("enterprise-private",6000000,"year","private",100000)
]);
const string=(v,n)=>{if(typeof v!=="string"||!v.trim()||v.length>200)throw E.unprocessable("Invalid "+n);return v.trim();};
const exact=(b,keys)=>{if(!b||typeof b!=="object"||Array.isArray(b)||Object.keys(b).some(k=>!keys.includes(k)))throw E.unprocessable("Unexpected request fields");};
const digest=v=>{if(typeof v!=="string"||!/^[0-9a-f]{64}$/.test(v))throw E.unprocessable("Expected SHA-256 fingerprint");return v;};
const hash=v=>sha256(canonical(v));
const planFor=id=>{const p=PLANS.find(x=>x.id===id);if(!p)throw E.unprocessable("Unknown plan; negotiated OEM terms require operator review");return p;};
const monthKey=()=>new Date().toISOString().slice(0,7);
function termEnd(start,interval){const d=new Date(start),day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+(interval==="year"?12:1));const bound=new Date(d);bound.setUTCMonth(bound.getUTCMonth()+1);bound.setUTCDate(0);d.setUTCDate(Math.min(day,bound.getUTCDate()));return d.getTime();}
const deny=()=>E.forbidden("An active commercial execution entitlement is required",{code:"commercial_entitlement_required"});
export function verifyLicense(envelope,{issuerId,issuerPublicKey,deploymentId,fingerprint,now=Date.now()}){
  if(!envelope||typeof envelope!=="object"||!envelope.claims||envelope.issuer!==issuerId||!ServiceSigner.verify(LICENSE_DOMAIN,envelope.claims,issuerPublicKey,envelope.signature))return null;
  const c=envelope.claims,p=PLANS.find(x=>x.id===c.planId);
  if(c.version!==1||c.audience!=="igl-runtime"||c.deploymentId!==deploymentId||c.fingerprint!==fingerprint||p?.profile!=="private"||c.planVersion!==p.version||typeof c.customerRef!=="string"||!c.customerRef||typeof c.licenseId!=="string"||!Number.isSafeInteger(c.issuedAt)||!Number.isSafeInteger(c.expiresAt)||c.issuedAt>now||c.expiresAt<=now||c.expiresAt-c.issuedAt>30*DAY||c.monthlyAdmissions!==p.monthlyAdmissions)return null;
  return c;
}
export function createCommercial({db,transaction:tx,env,signer,testSession,liveStore}){
  const finix=liveStore ? liveStore.finix : configureFinix(env);
  const mode=env.IGL_COMMERCIAL_MODE||"off";
  if(!["off","managed","licensed"].includes(mode))throw Error("Invalid IGL_COMMERCIAL_MODE");
  const get=(q,...args)=>db.prepare(q).bind(...args).first();
  const all=async(q,...args)=>(await db.prepare(q).bind(...args).all()).results;
  const run=async(q,...args)=>(await db.prepare(q).bind(...args).run()).meta;
  const fingerprint=sha256(signer.pub());
  let issuer, pins, relaySecret;
  if(mode==="managed"&&env.IGL_BILLING_RELAY_SECRET_FILE){relaySecret=readFileSync(env.IGL_BILLING_RELAY_SECRET_FILE,"utf8").trim();if(relaySecret.length<32||!env.IGL_BILLING_RELAY_ACTOR_ID)throw Error("Billing relay requires a dedicated >=32-character secret and a platform system identity ID");}
  if(mode==="managed"&&env.IGL_LICENSE_SIGNING_KEY_FILE){
    issuer=ServiceSigner.fromPem(string(env.IGL_LICENSE_ISSUER_ID,"license issuer"),readFileSync(env.IGL_LICENSE_SIGNING_KEY_FILE,"utf8"));
    if(issuer.publicKey.asymmetricKeyType!=="ed25519"||issuer.pub()===signer.pub())throw Error("Commercial issuer must be a distinct Ed25519 key");
  }
  if(mode==="licensed"){
    const key=readFileSync(env.IGL_LICENSE_ISSUER_PUBLIC_KEY_FILE,"utf8");
    const pub=createPublicKey(key);
    if(pub.asymmetricKeyType!=="ed25519"||pub.export({type:"spki",format:"der"}).toString("base64")===signer.pub())throw Error("Pin an independent Ed25519 license issuer");
    pins={issuerId:string(env.IGL_LICENSE_ISSUER_ID,"issuer ID"),issuerPublicKey:pub.export({type:"spki",format:"der"}).toString("base64"),deploymentId:string(env.IGL_DEPLOYMENT_ID,"deployment ID"),fingerprint};
  }
  const current=(tenant,now=Date.now())=>get("SELECT * FROM commercial_terms WHERE tenant_id=? AND status='active' AND start_at<=? AND end_at>? ORDER BY start_at DESC LIMIT 1",tenant,now,now);
  async function entitlement(tenant){
    if(mode==="off")return null;
    const account=await get("SELECT * FROM commercial_accounts WHERE tenant_id=?",tenant);
    if(account?.state!=="active")throw deny();
    if(mode==="licensed"){
      const row=await get("SELECT license_json FROM commercial_installation WHERE singleton=1 AND tenant_id=?",tenant);
      const c=row&&verifyLicense(JSON.parse(row.license_json),pins);
      if(!c||c.customerRef!==account.customer_ref)throw deny();
      return {monthlyAdmissions:c.monthlyAdmissions,planId:c.planId};
    }
    const term=await current(tenant),p=term&&JSON.parse(term.plan_json);
    if(!p||p.profile!=="managed"||!p.monthlyAdmissions)throw deny();
    return {monthlyAdmissions:p.monthlyAdmissions,planId:p.id};
  }
  const check=async tenant=>{await entitlement(tenant);};
  // Called within the exact gateway grant-consumption transaction, under its tenant lock.
  async function admit(tenant,execution){
    if(mode==="off")return;
    const ent=await entitlement(tenant),period=monthKey();
    const n=await get("SELECT count(*) AS n FROM commercial_admissions WHERE tenant_id=? AND period_key=?",tenant,period);
    if(n.n>=ent.monthlyAdmissions)throw E.tooMany(3600);
    await run("INSERT INTO commercial_admissions(execution_id,tenant_id,period_key,admitted_at) VALUES(?,?,?,?)",execution,tenant,period,Date.now());
  }
  const audit=(p,tenant,event,resource,details)=>appendAudit(db,tenant,{actor:p.actor,eventType:"commercial."+event,resource,details});
  async function invoice(tenant,p,start,end=termEnd(start,p.interval)){
    const id=uuid(),invoiceId=uuid(),paid=p.amountMinor===0;
    await run("INSERT INTO commercial_terms VALUES(?,?,?,?,?,?,?)",id,tenant,p.id,JSON.stringify(p),start,end,paid?"active":"pending");
    await run("INSERT INTO commercial_invoices VALUES(?,?,?,?,?,?,?)",invoiceId,tenant,id,p.amountMinor,p.currency,paid?"paid":"open",Date.now());
    return {id,invoiceId,startAt:start,endAt:end,amountMinor:p.amountMinor,currency:p.currency,status:paid?"paid":"open"};
  }
  async function provision(request,p,b){
    if(!p.tenantSettings.platform)throw E.forbidden("Provisioning must use the platform's own tenant");
    exact(b,mode==="managed"?["name","jurisdiction","customerRef","planId"]:["name","jurisdiction","license"]);
    const name=string(b.name,"organization"),jurisdiction=string(b.jurisdiction??"US","jurisdiction");
    if(jurisdiction.length>8)throw E.unprocessable("Invalid jurisdiction");
    const idem=string(request.headers.get("idempotency-key"),"idempotency key"),key=hash([p.keyId,idem]),requestHash=hash(b);
    const previous=await get("SELECT * FROM commercial_provisions WHERE request_key=?",key);
    if(previous){if(previous.request_hash!==requestHash)throw E.conflict("Provisioning idempotency conflict");return json({tenantId:previous.tenant_id,clientId:previous.client_id,replayed:true,note:"Initial secret is not retained; rotate or issue a new key using the existing admin API."});}
    const lic=mode==="licensed"?verifyLicense(b.license,pins):null;
    if(mode==="licensed"&&!lic)throw deny();
    const customerRef=lic?lic.customerRef:string(b.customerRef,"customer reference"),selected=lic?planFor(lic.planId):planFor(b.planId);
    if(mode==="managed"&&selected.profile==="sandbox"&&env.IGL_ENV!=="sandbox")throw E.unprocessable("Sandbox plan requires an isolated sandbox deployment");
    return tx(async()=>{
      if(await get("SELECT tenant_id FROM commercial_accounts WHERE customer_ref=?",customerRef))throw E.conflict("Customer reference already provisioned");
      if(mode==="licensed"&&await get("SELECT tenant_id FROM commercial_installation WHERE singleton=1"))throw E.conflict("This deployment is already assigned to one licensed tenant");
      const tenant=await createTenant(db,env,{name,jurisdiction,settings:{commercial:true}});
      const admin=await issueKey(db,env,{tenantId:tenant,scopes:SCOPES,label:"commercial initial admin",jurisdiction});
      await run("INSERT INTO commercial_accounts VALUES(?,?,?,?)",tenant,customerRef,"active",Date.now());
      await run("INSERT INTO commercial_provisions VALUES(?,?,?,?)",key,requestHash,tenant,admin.id);
      let billing=null;
      if(lic)await run("INSERT INTO commercial_installation VALUES(1,?,?,?)",tenant,JSON.stringify(b.license),lic.issuedAt);
      else billing=await invoice(tenant,selected,Date.now());
      await audit(p,tenant,"tenant_provisioned",{type:"tenant",id:tenant},{planId:selected.id,customerRef,profile:mode});
      return json({tenantId:tenant,clientId:admin.id,identityId:admin.identityId,apiKey:admin.secret,planId:selected.id,billing,note:"Store this initial credential securely; it is never returned again."},201);
    });
  }
  async function payment(p,tenant,invoiceId,kind,b,source,atomic=tx){
    exact(b,["eventRef","amountMinor","currency"]);
    const eventRef=string(b.eventRef,"unique external settlement/reversal reference"),requestHash=hash({tenant,invoiceId,kind,...b});
    return atomic(async()=>{
      const event=await get("SELECT * FROM commercial_billing_events WHERE event_ref=?",eventRef);
      if(event){if(event.request_hash!==requestHash)throw E.conflict("Billing event reference reused with different details");return json({status:kind,replayed:true});}
      const i=await get("SELECT * FROM commercial_invoices WHERE tenant_id=? AND id=?",tenant,invoiceId);if(!i)throw E.notFound();
      if(!Number.isSafeInteger(b.amountMinor)||b.amountMinor!==i.amount_minor||b.currency!==i.currency||!i.amount_minor)throw E.unprocessable("Exact nonzero invoice amount/currency required");
      if(i.status!==(kind==="paid"?"open":"paid"))throw E.conflict("Invoice state does not permit this event");
      const inserted=await run("INSERT OR IGNORE INTO commercial_billing_events VALUES(?,?,?,?,?,?)",eventRef,tenant,i.id,kind,requestHash,Date.now());
      if(inserted.changes!==1)throw E.conflict("Billing event reference was already reserved");
      await run("UPDATE commercial_invoices SET status=? WHERE id=? AND tenant_id=?",kind,i.id,tenant);
      await run("UPDATE commercial_terms SET status=? WHERE id=? AND tenant_id=?",kind==="paid"?"active":"reversed",i.term_id,tenant);
      await audit(p,tenant,"invoice_"+kind,{type:"invoice",id:i.id},{eventRef,amountMinor:b.amountMinor,currency:b.currency,source});
      return json({status:kind});
    });
  }
  async function relay(request){
    if(!relaySecret||mode!=="managed")throw E.notFound("Billing relay is not configured");
    if(request.method!=="POST")throw E.notFound();
    const raw=await request.text(),ts=request.headers.get("x-igl-billing-timestamp"),sig=request.headers.get("x-igl-billing-signature");
    if(!/^\d{10}$/.test(ts||"")||Math.abs(Date.now()-Number(ts)*1000)>300000||!/^([a-f0-9]{64})$/.test(sig||""))throw E.unauthorized("Missing or expired billing relay signature");
    const expected=createHmac("sha256",relaySecret).update(ts+"\n"+raw).digest();
    if(!timingSafeEqual(expected,Buffer.from(sig,"hex")))throw E.unauthorized("Invalid billing relay signature");
    let body;try{body=JSON.parse(raw);}catch{throw E.badRequest("Malformed billing event");}
    exact(body,["tenantId","invoiceId","kind","eventRef","amountMinor","currency"]);
    if(!["paid","reversed"].includes(body.kind)||body.tenantId!==request.headers.get("x-igl-tenant-id"))throw E.forbidden("Billing event tenant or type mismatch");
    const actor=await get("SELECT i.id,t.settings FROM identities i JOIN tenants t ON t.id=i.tenant_id WHERE i.id=? AND i.type='system' AND i.status='active' AND t.environment=?",env.IGL_BILLING_RELAY_ACTOR_ID,env.IGL_ENV);
    if(!actor||!JSON.parse(actor.settings).platform)throw E.forbidden("Billing relay identity is inactive or not a platform workload");
    const {tenantId,invoiceId,kind,...details}=body;
    return payment({actor:{identityId:actor.id,organizationId:null,roleIds:[]}},string(tenantId,"tenant"),string(invoiceId,"invoice ID"),kind,details,"authenticated_billing_relay");
  }
  async function handle(request){
    const url=new URL(request.url),path=url.pathname;
    if(!path.startsWith("/v1/commercial/"))return null;
    if(mode==="off")throw E.notFound("Commercial control plane is not enabled");
    if(path==="/v1/commercial/billing-events")return relay(request);
    if(path==="/v1/commercial/plans"&&request.method==="GET")return json({plans:PLANS,quoteOnly:["oem"],currency:"USD",usageBilling:"Fixed term; admissions are capacity, not automatic overage charges"});
    const p=await authenticate({request,env,db,signer,route:{scopes:[],keyHeader:true},url});
    const platform=p.scopes.includes("igl.platform");
    const admin=p.scopes.includes("igl.admin");
    await rateLimit(db,env,"commercial:"+p.keyId,request.method==="GET"?1:5);
    if(path==="/v1/commercial/accounts"&&request.method==="GET"){
      if(!platform||!p.tenantSettings.platform)throw E.forbidden("Platform tenant required");
      return json({accounts:await all("SELECT a.*,t.name FROM commercial_accounts a JOIN tenants t ON t.id=a.tenant_id ORDER BY a.created_at DESC LIMIT 100")});
    }
    if(path==="/v1/commercial/account"&&request.method==="GET"){
      if(!platform&&!admin)throw E.forbidden("Tenant administrator required");
      const account=await get("SELECT * FROM commercial_accounts WHERE tenant_id=?",p.tenantId);
      if(!account)throw E.notFound("Tenant has no commercial account");
      const term=await current(p.tenantId);
      const usage=await get("SELECT count(*) AS admitted, SUM(CASE WHEN e.status='verified' THEN 1 ELSE 0 END) AS verified FROM commercial_admissions a JOIN runtime_executions e ON e.id=a.execution_id AND e.tenant_id=a.tenant_id WHERE a.tenant_id=? AND a.period_key=?",p.tenantId,monthKey());
      const installed=await get("SELECT license_json FROM commercial_installation WHERE tenant_id=?",p.tenantId);
      let effective=null;try{effective=await entitlement(p.tenantId);}catch(error){if(error.status!==403)throw error;}
      return json({account,finixCheckout:finix?.origin?"sandbox":null,canManageCommercial:platform,activeTerm:term,effective,usage:{period:monthKey(),admitted:usage.admitted,verified:usage.verified??0},invoices:await all("SELECT i.*, t.plan_id FROM commercial_invoices i JOIN commercial_terms t ON i.term_id=t.id AND i.tenant_id=t.tenant_id WHERE i.tenant_id=? ORDER BY i.created_at DESC LIMIT 100",p.tenantId),deployments:await all("SELECT * FROM commercial_deployments WHERE tenant_id=? ORDER BY created_at DESC LIMIT 100",p.tenantId),licenses:await all("SELECT id,deployment_id,issued_at,expires_at FROM commercial_licenses WHERE tenant_id=? ORDER BY issued_at DESC LIMIT 100",p.tenantId),installedLicense:installed?JSON.parse(installed.license_json).claims:null});
    }
    const checkout=path.match(/^\/v1\/commercial\/invoices\/([^/]+)\/finix\/(checkout|verify)$/);
    if(checkout && request.method==="POST"){
      if(!admin&&!platform)throw E.forbidden("Tenant administrator required");
      exact(await readJson(request),[]);
      return finixInvoice({config:finix,tenant:p.tenantId,invoiceId:checkout[1],action:checkout[2],get,run,payment,principal:p,audit});
    }
    if(!platform)throw E.forbidden("Platform commercial administrator required");
    if(request.method!=="POST")throw E.notFound();
    const b=await readJson(request),tenant=p.tenantId;
    if(path==="/v1/commercial/provision")return provision(request,p,b);
    if(path==="/v1/commercial/adopt"&&mode==="managed"){
      exact(b,["customerRef","planId"]);if(p.tenantSettings.platform)throw E.forbidden("Cannot bill the platform tenant");
      const selected=planFor(b.planId);if(selected.profile==="sandbox"&&env.IGL_ENV!=="sandbox")throw E.unprocessable("Sandbox plan requires sandbox");
      return tx(async()=>{if(await get("SELECT tenant_id FROM commercial_accounts WHERE tenant_id=? OR customer_ref=?",tenant,string(b.customerRef,"customer reference")))throw E.conflict("Already provisioned");await run("INSERT INTO commercial_accounts VALUES(?,?,?,?)",tenant,b.customerRef.trim(),"active",Date.now());const billing=await invoice(tenant,selected,Date.now());await audit(p,tenant,"adopted",{type:"tenant",id:tenant},{planId:selected.id});return json({billing},201);});
    }
    const account=await get("SELECT * FROM commercial_accounts WHERE tenant_id=?",tenant);
    if(!account)throw E.notFound("Tenant has no commercial account");
    if(path==="/v1/commercial/state"){
      exact(b,["state"]);if(!["active","suspended"].includes(b.state))throw E.unprocessable("Invalid account state");
      return tx(async()=>{await run("UPDATE commercial_accounts SET state=? WHERE tenant_id=?",b.state,tenant);await audit(p,tenant,"state",{type:"tenant",id:tenant},{state:b.state});return json({state:b.state});});
    }
    if(path==="/v1/commercial/renew"&&mode==="managed"){
      if(await get("SELECT tenant_id FROM commercial_store WHERE tenant_id=?",tenant))throw E.conflict("Finix manages this subscription");
      exact(b,["planId"]);const selected=planFor(b.planId);if(selected.profile==="sandbox"&&env.IGL_ENV!=="sandbox")throw E.unprocessable("Sandbox plan requires sandbox");
      return tx(async()=>{const last=await get("SELECT * FROM commercial_terms WHERE tenant_id=? AND status<>'reversed' ORDER BY end_at DESC LIMIT 1",tenant);if(last&&(last.status==="pending"||last.start_at>Date.now()))throw E.conflict("An unresolved or future term already exists");const billing=await invoice(tenant,selected,Math.max(Date.now(),last?.end_at??0));await audit(p,tenant,"renewal_invoiced",{type:"invoice",id:billing.invoiceId},{planId:selected.id});return json({billing},201);});
    }
    const cancel=path.match(/^\/v1\/commercial\/invoices\/([^/]+)\/void$/);
    if(cancel&&mode==="managed"){
      exact(b,[]);return tx(async()=>{const i=await get("SELECT * FROM commercial_invoices WHERE tenant_id=? AND id=? AND status='open'",tenant,cancel[1]);if(!i)throw E.notFound("Open invoice not found");await run("UPDATE commercial_invoices SET status='reversed' WHERE id=? AND tenant_id=?",i.id,tenant);await run("UPDATE commercial_terms SET status='reversed' WHERE id=? AND tenant_id=?",i.term_id,tenant);await audit(p,tenant,"invoice_voided",{type:"invoice",id:i.id},{});return json({status:"reversed",reason:"voided_unpaid"});});
    }
    const m=path.match(/^\/v1\/commercial\/invoices\/([^/]+)\/(settle|reverse)$/);
    if(m&&mode==="managed"){
      return payment(p,tenant,m[1],m[2]==="settle"?"paid":"reversed",b,"platform_attested_external_ledger");
    }
    if(path==="/v1/commercial/deployments"&&mode==="managed"){
      exact(b,["deploymentId","fingerprint"]);const deploymentId=string(b.deploymentId,"deployment ID"),fp=digest(b.fingerprint);
      return tx(async()=>{const term=await current(tenant);if(account.state!=="active"||!term||JSON.parse(term.plan_json).profile!=="private")throw deny();
        if(await get("SELECT id FROM commercial_deployments WHERE tenant_id=? AND status='registered'",tenant))throw E.conflict("This commercial plan allows one active private deployment");
        if(await get("SELECT id FROM commercial_deployments WHERE id=?",deploymentId))throw E.conflict("Deployment identifier already registered");
        await run("INSERT INTO commercial_deployments VALUES(?,?,?,?,?)",deploymentId,tenant,fp,"registered",Date.now());
        await audit(p,tenant,"deployment_registered",{type:"deployment",id:deploymentId},{fingerprint:fp});return json({deploymentId,fingerprint:fp},201);
      });
    }
    const d=path.match(/^\/v1\/commercial\/deployments\/([^/]+)\/(license|revoke)$/);
    if(d&&mode==="managed"){
      exact(b,[]);return tx(async()=>{
        const deployment=await get("SELECT * FROM commercial_deployments WHERE tenant_id=? AND id=? AND status='registered'",tenant,d[1]);if(!deployment)throw E.notFound();
        if(d[2]==="revoke"){await run("UPDATE commercial_deployments SET status='revoked' WHERE id=? AND tenant_id=?",d[1],tenant);await audit(p,tenant,"deployment_revoked",{type:"deployment",id:d[1]},{});return json({status:"revoked",note:"Existing offline licenses remain valid until expiry."});}
        const term=await current(tenant);if(account.state!=="active"||!term||JSON.parse(term.plan_json).profile!=="private"||!issuer)throw deny();
        const selected=JSON.parse(term.plan_json),issuedAt=Date.now(),expiresAt=Math.min(term.end_at,issuedAt+30*DAY);
        const claims={version:1,audience:"igl-runtime",licenseId:uuid(),customerRef:account.customer_ref,deploymentId:deployment.id,fingerprint:deployment.fingerprint,planId:selected.id,planVersion:selected.version,monthlyAdmissions:selected.monthlyAdmissions,issuedAt,expiresAt};
        const license={issuer:issuer.id,claims,signature:await issuer.sign(LICENSE_DOMAIN,claims)};
        await run("INSERT INTO commercial_licenses VALUES(?,?,?,?,?,?)",claims.licenseId,tenant,deployment.id,JSON.stringify(license),issuedAt,expiresAt);
        await audit(p,tenant,"license_issued",{type:"license",id:claims.licenseId},{deploymentId:deployment.id,expiresAt});return json(license,201);
      });
    }
    if(path==="/v1/commercial/license"&&mode==="licensed"){
      exact(b,["license"]);const c=verifyLicense(b.license,pins);if(!c||c.customerRef!==account.customer_ref)throw deny();
      return tx(async()=>{const row=await get("SELECT * FROM commercial_installation WHERE tenant_id=?",tenant);if(!row||c.issuedAt<=row.issued_at)throw E.conflict("License renewal must be newer than the installed license");await run("UPDATE commercial_installation SET license_json=?,issued_at=? WHERE tenant_id=?",JSON.stringify(b.license),c.issuedAt,tenant);await audit(p,tenant,"license_updated",{type:"license",id:c.licenseId},{expiresAt:c.expiresAt});return json({expiresAt:c.expiresAt});});
    }
    throw E.notFound();
  }
  const storefront=createStorefront({env,db,signer,testSession,liveStore,finix,tx,get,run,payment,invoice,audit,planFor,current,exact,hash});
  return {mode,handle,check,admit,fingerprint,storefront};
}
