// Managed storefront. Production is available only through the dedicated live Worker. A subscription is a schedule, never proof of payment.
import {createHmac,timingSafeEqual} from "node:crypto";
import {adminFetch,issueKey} from "../platform/api/src/admin.js";
import {mintToken} from "../platform/api/src/lib/auth.js";
import {E,json,readJson,uuid} from "../platform/api/src/lib/http.js";
import worker from "../platform/api/src/index.js";
import {requireAccess} from "../platform/ops/src/access.js";
import {createBuyer,tokenizeBuyerCard,subscribeBuyer,getSubscription,cancelSubscription,
  getTransfer,getTransferReversals,buyerSubscriptions,buyerTransfers,FinixError,getIdentity} from "../platform/ops/src/finix.js";
import {provider,secret} from "./finix.mjs";

const actor=identityId=>({actor:{identityId,organizationId:null,roleIds:[]}});
const mismatch=()=>E.conflict("Payment needs review. Contact billing support.");
const validTransfer=id=>/^TR[a-zA-Z0-9]+$/.test(id);
const inline=fn=>fn(); // invoice, term and event share one outer transaction

// Finix can omit _embedded for an empty transfer page. Require the
// exact provider collection and filter, an explicit terminal cursor and
// no next link before interpreting that response as an empty ledger.
function transfers(page,path,buyer,origin="https://finix.sandbox-payments-api.com"){
  if(!page||page.page?.next_cursor||page._links?.next?.href)throw mismatch();
  if(Array.isArray(page._embedded?.transfers))return page._embedded.transfers;
  if ("_embedded" in page || !page.page?.limit || page.page.next_cursor !== null || !page._links?.self?.href)throw mismatch();
  const url=new URL(page._links.self.href);
  if(url.origin!==origin||url.pathname!==path||
     (buyer&&(url.searchParams.get("buyer_identity_id")!==buyer||[...url.searchParams].length!==1)))throw mismatch();
  return [];
}

async function notification(request,key){
  const header=request.headers.get("finix-signature")||"";
  const ts=header.match(/(?:^|,)\s*timestamp=(\d{10})(?=,|$)/)?.[1];
  const sig=header.match(/(?:^|,)\s*sig=([0-9a-f]{64})(?=,|$)/i)?.[1];
  if(!ts||!sig||Math.abs(Date.now()-Number(ts)*1000)>300000)throw E.unauthorized();
  const raw=Buffer.from(await request.arrayBuffer());
  const expected=createHmac("sha256",key).update(ts+":").update(raw).digest();
  if(!timingSafeEqual(expected,Buffer.from(sig,"hex")))throw E.unauthorized();
  try{return JSON.parse(raw.toString("utf8"));}catch{throw E.badRequest("Invalid event");}
}

// Keep the original anniversary across short months. A late delivery cannot
// start a fresh month or add multiple terms for retries in the same period.
export function period(anchor,time){
  const a=new Date(anchor),d=new Date(time);
  function boundary(n){
    const day=Math.min(a.getUTCDate(),new Date(Date.UTC(a.getUTCFullYear(),a.getUTCMonth()+n+1,0)).getUTCDate());
    const b=new Date(anchor);
    b.setUTCMonth(a.getUTCMonth()+n,day);
    return b.getTime();
  }
  let cycle=(d.getUTCFullYear()-a.getUTCFullYear())*12+d.getUTCMonth()-a.getUTCMonth();
  if(time<boundary(cycle))cycle--;
  return {cycle,start:boundary(cycle),end:boundary(cycle+1)};
}

export function createStorefront({env,db,signer,testSession,liveStore,finix,tx,get,run,payment,invoice,audit,planFor,current,exact,hash}){
  if(!env.IGL_STOREFRONT||env.IGL_STOREFRONT==="off")return null;
  const access={ACCESS_TEAM_DOMAIN:env.IGL_STORE_ACCESS_TEAM_DOMAIN,ACCESS_AUD:env.IGL_STORE_ACCESS_AUD};
  const signingKey=secret(env,"FINIX_WEBHOOK_SIGNING_KEY");
  const edgeTest=env.IGL_STORE_TEST_MODE==="one-cycle"&&typeof testSession==="function";
  const live=!!liveStore;
  if(live && (env.IGL_STOREFRONT!=="live" || env.IGL_ENV!=="production" ||
    env.IGL_COMMERCIAL_MODE!=="managed" || finix?.client?.FINIX_ENV!=="live" ||
    env.IGL_STORE_TEST_MODE || testSession || !signingKey || finix.client.FINIX_BASE_URL ||
    typeof liveStore.session!=="function" || typeof liveStore.provision!=="function"))throw Error("Incomplete live storefront");
  if(!live&&(env.IGL_STOREFRONT!=="sandbox"||!finix||!signingKey||(!edgeTest&&(!access.ACCESS_AUD||
      !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(access.ACCESS_TEAM_DOMAIN))))){
    throw Error("Storefront requires sandbox checkout, webhook signing key and dedicated Access configuration");
  }
  const {client,merchant,application,terms}=finix;
  // The dedicated acceptance deployment allows one verified tester and one
  // immutable Developer cycle. Tenant uniqueness survives process restarts.
  const single=env.IGL_STORE_TEST_MODE==="one-cycle";
  const tester=env.IGL_STORE_TEST_EMAIL?.trim().toLowerCase();
  if((env.IGL_STORE_TEST_MODE&&!single)||(single&&!tester)||(!single&&tester))
    throw Error("One-cycle checkout requires a dedicated test email and mode");
  const ownerRow=owner=>get("SELECT * FROM commercial_store WHERE owner_hash=?",owner);
  const bound=(s,row,plan)=>s.application_id===application&&s.linked_to===merchant&&s.linked_type==="MERCHANT"&&
    (plan.testCycles!==1||s.total_billing_intervals===1)&&s.amount===plan.amountMinor&&s.currency===plan.currency&&s.billing_interval==="MONTHLY"&&
    s.subscription_details?.collection_method==="BILL_AUTOMATICALLY"&&
    s.buyer_details?.identity_id===row.buyer&&s.buyer_details.instrument_id===row.instrument&&
    s.tags?.customer===row.tenant_id&&s.tags.app==="idme"&&s.tags.tier===plan.id;

  async function signup(owner,email,b){
    if(!["developer","business"].includes(b.planId)||typeof b.organization!=="string"||!b.organization.trim())
      throw E.unprocessable("Choose a monthly plan and workspace name");
    const selected=planFor(b.planId);
    const plan=single?{...selected,testCycles:1}:selected;
    return tx(async()=>{
      if(single&&await get("SELECT tenant_id FROM commercial_accounts WHERE customer_ref=?","store:single-test"))
        throw E.conflict("Test workspace already reserved");
      const sandboxSignup=async()=>{
        const url=new URL("http://localhost/sandbox/signup");
        const request=new Request(url,{method:"POST",headers:{"content-type":"application/json","cf-connecting-ip":owner},
          body:JSON.stringify({organization:b.organization.trim(),email,jurisdiction:"US"})});
        const result=await adminFetch({request,url,env,db,signer,requestId:uuid()});
        return result.json();
      };
      const {tenantId,identityId,clientId}=live ?
        await liveStore.provision(b.organization.trim(),email) : await sandboxSignup();
      // Never expose the signup key. Use a short-lived, read-only session for whoami.
      await run("UPDATE api_keys SET scopes=? WHERE id=?",JSON.stringify(["igl.read"]),clientId);
      const service=await issueKey(db,env,{tenantId,scopes:[],label:"Finix billing"});
      await run("UPDATE api_keys SET status='revoked' WHERE id=?",service.id);
      await run("INSERT INTO commercial_accounts VALUES(?,?,'active',?)",tenantId,single?"store:single-test":"store:"+owner,Date.now());
      await run("INSERT INTO commercial_store (owner_hash,tenant_id,person_id,client_id,service_id,plan_json,merchant,application,state,created_at) VALUES(?,?,?,?,?,?,?,?,'signup',?)",
        owner,tenantId,identityId,clientId,service.identityId,JSON.stringify(plan),merchant,application,Date.now());
      return ownerRow(owner);
    });
  }

  async function subscribe(row,email,b,plan){
    exact(b,["action","token","planId","amountMinor","termsUrl","consent","testCycles",...(live?["firstName","lastName","privacyUrl"]:[])]);
    if(live&&(!liveStore.enabled||b.privacyUrl!==liveStore.privacy||plan.testCycles!==undefined||
      ![b.firstName,b.lastName].every(n=>typeof n==="string"&&n.trim()&&n.length<=60)||
      !["developer","business"].includes(plan.id)||plan.currency!=="USD"||
      plan.amountMinor!==(plan.id==="developer"?9900:49900)))throw E.unprocessable("Confirm the current monthly plan and billing name");
    if(single!==(plan.testCycles===1)||b.testCycles!==plan.testCycles||
       (single&&(plan.id!=="developer"||plan.amountMinor!==9900||plan.currency!=="USD")))
      throw E.unprocessable("Confirm the authorized sandbox cycle");
    if(b.consent!==true||b.termsUrl!==terms||b.amountMinor!==plan.amountMinor||b.planId!==plan.id||
       !/^TK[a-zA-Z0-9_-]{5,120}$/.test(b.token))throw E.unprocessable("Confirm the current price and recurring terms");
    if(row.state!=="signup")throw E.conflict("Check the existing subscription before trying again.");
    const tenant=row.tenant_id;
    const buyer=await provider(()=>live?liveStore.buyer(email,b.firstName.trim(),b.lastName.trim()):createBuyer(client,email,edgeTest));
    if(!/^ID[a-zA-Z0-9]+$/.test(buyer.id))throw mismatch();
    const card=await provider(()=>tokenizeBuyerCard(client,buyer.id,b.token));
    if(!/^PI[a-zA-Z0-9]+$/.test(card.id)||card.identity!==buyer.id||card.application!==application||
       card.enabled!==true||card.type!=="PAYMENT_CARD")throw mismatch();
    // Reserve before the only money-moving call. Never retry an ambiguous POST.
    await tx(async()=>{
      const changed=await run("UPDATE commercial_store SET state='creating',buyer=?,instrument=?,consent_at=?,terms_url=? WHERE tenant_id=? AND state='signup'",
        buyer.id,card.id,Date.now(),terms,tenant);
      if(changed.changes!==1)throw mismatch();
      if(edgeTest)await run("INSERT INTO commercial_store_attempt (tenant_id,revision,denied) VALUES(?,?,0)",tenant,env.IGL_STORE_KEY_REVISION);
      await audit(actor(row.person_id),tenant,"recurring_consent",{type:"tenant",id:tenant},{plan,terms,...(live?{privacy:liveStore.privacy}:{})});
    });
    await schedule(tenant,plan,buyer,card,row);
  }

  async function schedule(tenant,plan,buyer,card,row){
    try{
      const s=await subscribeBuyer(client,{
        amount:plan.amountMinor,currency:plan.currency,billing_interval:"MONTHLY",linked_type:"MERCHANT",linked_to:merchant,
        ...(single?{total_billing_intervals:1}:{}),
        buyer_details:{identity_id:buyer.id,instrument_id:card.id},
        subscription_details:{collection_method:"BILL_AUTOMATICALLY",send_receipt:live,send_invoice:false},
        nickname:edgeTest?"IDME Developer":"ID-ME.AI "+plan.id,tags:{app:"idme",tier:plan.id,customer:tenant}
      });
      const anchor=Date.parse(s.first_charge_at);
      if(!/^subscription_[a-zA-Z0-9_-]+$/.test(s.id)||!bound(s,{...row,buyer:buyer.id,instrument:card.id},plan)||
          !Number.isFinite(anchor)||!(["ACTIVE","NOT_STARTED"].includes(s.state)||(single&&s.state==="EXPIRED")))throw mismatch();
      await run("UPDATE commercial_store SET state='pending',subscription_id=?,anchor_at=? WHERE tenant_id=?",s.id,anchor,tenant);
    }catch(error){
      await run("UPDATE commercial_store SET state='review' WHERE tenant_id=? AND state='creating'",tenant);
      // Only expose a status code. Provider bodies may contain buyer data.
      if (edgeTest && error instanceof FinixError){
        const denied=error.status===403||error.status===401||
          (error.status===422&&/access is denied/i.test(error.message));
        if(denied)await run("UPDATE commercial_store_attempt SET denied=1 WHERE tenant_id=?",tenant);
        throw E.conflict(denied?"Finix denied subscription creation. No payment was authorized.":
          "Sandbox subscription request failed (HTTP "+error.status+"). Check account before continuing.");
      }
      if(!(error instanceof FinixError)&&error.status===409)throw error;
      return provider(()=>{throw error;});
    }
  }

  // Only the isolated single-tester deployment can reconcile an unresolved
  // reservation here. Read both ledgers. Any record, partial result or
  // inaccessible ledger prevents a second submission.
  async function review(row,plan){
    if(!edgeTest||row.state!=="review"||row.subscription_id||row.terms_url!==terms||
       !/^ID[a-zA-Z0-9]+$/.test(row.buyer)||!/^PI[a-zA-Z0-9]+$/.test(row.instrument)||
       plan.id!=="developer"||plan.testCycles!==1||plan.amountMinor!==9900||plan.currency!=="USD")return null;
    for(const [resource,lookup] of [["subscriptions",buyerSubscriptions],["transfers",buyerTransfers]]){
      let page;
      try{page=await lookup(client,row.buyer);}
      catch(e){
        const status=e instanceof FinixError?" (HTTP "+e.status+")":"";
        return {message:"Finix could not verify "+resource+status+". Payment remains on hold."};
      }
      let list=page?._embedded?.[resource];
      if(resource==="transfers"){
        try{list=transfers(page,"/transfers",row.buyer);}catch{return {message:"Finix transfer results are incomplete. Payment remains on hold."};}
      }
      if(!Array.isArray(list)||list.length||page.page?.next_cursor||page._links?.next?.href)
        return {message:"Finix "+resource+" require review. No further payment will be submitted."};
    }
    const elapsed=Date.now()-row.consent_at;
    if(elapsed<300000||elapsed>7200000)return {message:"No subscription or transfer found. Checkout remains on hold."};
    const hold={message:"No subscription or transfer found. Review the sandbox API settings."};
    // The operator identifies an updated sandbox credential configuration.
    // A timeout or an unknown result cannot be released by a key change.
    const previous=await get("SELECT revision,denied FROM commercial_store_attempt WHERE tenant_id=?",row.tenant_id);
    if(!env.IGL_STORE_KEY_REVISION||!previous?.denied||previous.revision===env.IGL_STORE_KEY_REVISION)return hold;
    const buyer=await provider(()=>getIdentity(client,row.buyer));
    if(buyer.id!==row.buyer||buyer.entity?.email!==tester||!buyer.entity.first_name||!buyer.entity.last_name)return hold;
    return {message:"Finix confirms no subscription or transfer. Sandbox permissions updated.",resume:true};
  }

  async function reconcile(id,lock){
    if(!validTransfer(id))throw E.badRequest("Invalid transfer reference");
    let debit=await provider(()=>getTransfer(client,id));
    if(debit.id!==id||debit.merchant!==merchant||debit.application!==application)return;
    if(debit.type==="REVERSAL"&&validTransfer(debit.parent_transfer)){
      const parent=debit.parent_transfer;
      debit=await provider(()=>getTransfer(client,parent));
      if(debit.id!==parent)throw mismatch();
    }
    const subId=debit.tags?.subscription_id;
    if(debit.merchant!==merchant||debit.application!==application||debit.type!=="DEBIT"||
       debit.state!=="SUCCEEDED"||!subId)return;
    const found=await lock("store-sub:"+subId,()=>get("SELECT tenant_id FROM commercial_store WHERE subscription_id=?",subId));
    if(!found){
      // A first debit can race the response to subscription creation.
      const waiting=await lock("store-instrument:"+debit.source,()=>get("SELECT tenant_id FROM commercial_store WHERE instrument=? AND state IN ('creating','review')",debit.source));
      if(waiting)throw mismatch();
      return;
    }
    const tenant=found.tenant_id;
    await lock("tenant:"+tenant,async()=>{
      const row=await get("SELECT * FROM commercial_store WHERE tenant_id=?",tenant);
      const plan=JSON.parse(row.plan_json);
      if(row.merchant!==merchant||row.application!==application||row.instrument!==debit.source||
         debit.amount!==plan.amountMinor||debit.currency!==plan.currency)throw mismatch();
      const existing=await get("SELECT invoice_id FROM commercial_store_cycles WHERE transfer_id=? AND tenant_id=?",debit.id,tenant);
      const page=await provider(()=>getTransferReversals(client,debit.id));
      const refunds=transfers(page,"/transfers/"+debit.id+"/reversals",null,live?"https://finix.live-payments-api.com":undefined);
      const event=t=>({eventRef:"finix:"+client.FINIX_ENV+":"+t.id,amountMinor:t.amount,currency:t.currency});
      const system=actor(row.service_id);
      if(refunds.length){
        const r=refunds.find(t=>t.state==="SUCCEEDED"&&t.type==="REVERSAL"&&t.parent_transfer===debit.id&&
          validTransfer(t.id)&&t.application===application&&t.merchant===merchant&&t.amount===debit.amount&&t.currency===debit.currency);
        if(!r)throw mismatch();
        if(existing)await payment(system,tenant,existing.invoice_id,"reversed",event(r),"finix_subscription");
        return;
      }
      if(existing)return;
      if(id!==debit.id)throw mismatch();
      const s=await provider(()=>getSubscription(client,subId));
      if(s.id!==subId||!bound(s,row,plan)||Date.parse(s.first_charge_at)!==row.anchor_at||
         !["ACTIVE","CANCELED","EXPIRED"].includes(s.state))throw mismatch();
      const time=Date.parse(debit.created_at);
      if(!Number.isFinite(time)||time<row.anchor_at||time>Date.now()+300000)throw mismatch();
      const {cycle,start,end}=period(row.anchor_at,time);
      if(plan.testCycles===1&&cycle!==0)throw mismatch();
      if(await get("SELECT transfer_id FROM commercial_store_cycles WHERE tenant_id=? AND cycle=?",tenant,cycle))throw mismatch();
      await tx(async()=>{
        const bill=await invoice(tenant,plan,start,end);
        await run("INSERT INTO commercial_store_cycles VALUES(?,?,?,?)",debit.id,tenant,cycle,bill.invoiceId);
        await payment(system,tenant,bill.invoiceId,"paid",event(debit),"finix_subscription",inline);
        if(row.state!=="canceled")await run("UPDATE commercial_store SET state=? WHERE tenant_id=?",s.state==="ACTIVE"?"active":"canceled",tenant);
      });
    });
  }

  return async function handle(request,lock){
    if(request.method!=="POST")throw E.notFound();
    if(new URL(request.url).pathname==="/v1/store/finix"){
      const event=await notification(request,signingKey);
      if(event?.entity==="transfer"){
        const entries=event._embedded?.transfers;
        if(!Array.isArray(entries))throw E.badRequest("Missing transfers");
        for(const t of entries)await reconcile(t.id,lock);
      }
      return json({received:true});
    }
    if(!live&&!edgeTest&&!request.headers.has("cf-access-jwt-assertion"))throw E.unauthorized();
    const {claims:c,mode}=live?await liveStore.session():edgeTest?await testSession(request):await requireAccess(request,access);
    const now=Date.now()/1000;
    if(mode!==(live?"github-live":edgeTest?"github-test":"access")||!c?.iss||!Number.isFinite(c.exp)||c.exp<=now||c.nbf>now||!c.sub||!c.email)throw E.unauthorized();
    if(single&&String(c.email).toLowerCase()!==tester)throw E.forbidden("Restricted sandbox test");
    const owner=hash([c.iss,c.sub]),b=await readJson(request);
    if(live&&!liveStore.enabled&&["signup","subscribe"].includes(b?.action))throw E.forbidden("New subscriptions are paused.");
    if(single&&b?.action==="signup"&&b.planId!=="developer")throw E.unprocessable("Developer test only");
    if(b?.action==="signup")exact(b,["action","organization","planId"]);
    else if(live&&b?.action==="studio")exact(b,["action","file","approved","record"]);
    else if(edgeTest&&b?.action==="resume")exact(b,["action","amountMinor","testCycles","consent","termsUrl"]);
    else if(b?.action!=="subscribe")exact(b,["action"]);
    const saved=await lock("store:"+owner,async()=>{
      const old=await ownerRow(owner);
      return !old&&b.action==="signup"?signup(owner,c.email,b):old;
    });
    if(!saved){
      if(b.action!=="status")throw E.notFound();
      return json({state:"new",email:c.email});
    }
    const tenant=saved.tenant_id;
    return lock("tenant:"+tenant,async()=>{
      let row=await ownerRow(owner);
      if(row.application!==application||row.merchant!==merchant)throw mismatch();
      if(!single&&b.action==="signup"&&row.state==="signup"&&["developer","business"].includes(b.planId)){
        await run("UPDATE commercial_store SET plan_json=? WHERE tenant_id=? AND state='signup'",JSON.stringify(planFor(b.planId)),tenant);
        row=await ownerRow(owner);
      }
      const plan=JSON.parse(row.plan_json);
      const account=await get("SELECT state FROM commercial_accounts WHERE tenant_id=?",tenant);
      if(edgeTest&&b.action==="resume"){
        if(account.state!=="active"||b.consent!==true||b.amountMinor!==9900||b.testCycles!==1||
           b.termsUrl!==terms)throw mismatch();
        const approval=await review(row,plan);
        if(!approval?.resume)throw mismatch();
        await tx(async()=>{
          const claim=await run("UPDATE commercial_store_attempt SET revision=?,denied=0 WHERE tenant_id=? AND denied=1 AND revision<>?",
            env.IGL_STORE_KEY_REVISION,tenant,env.IGL_STORE_KEY_REVISION);
          if(claim.changes!==1)throw mismatch();
          const moved=await run("UPDATE commercial_store SET state='creating' WHERE tenant_id=? AND state='review' AND subscription_id IS NULL",tenant);
          if(moved.changes!==1)throw mismatch();
          await audit(actor(row.person_id),tenant,"sandbox_consent_reconfirmed",{type:"tenant",id:tenant},{plan,terms});
        });
        await schedule(tenant,plan,{id:row.buyer},{id:row.instrument},row);
      }else if(b.action==="subscribe"){
        if(account.state!=="active")throw E.forbidden("Account suspended");
        await subscribe(row,c.email,b,plan);
      }else if(b.action==="cancel"&&row.state!=="canceled"){
        if(!row.subscription_id)throw mismatch();
        const sub=await provider(()=>getSubscription(client,row.subscription_id));
        if(sub.id!==row.subscription_id||!bound(sub,row,plan))throw mismatch();
        if(sub.state!=="CANCELED")await provider(()=>cancelSubscription(client,row.subscription_id));
        const check=await provider(()=>getSubscription(client,row.subscription_id));
        if(check.id!==row.subscription_id||check.state!=="CANCELED")throw mismatch();
        await tx(async()=>{
          await run("UPDATE commercial_store SET state='canceled' WHERE tenant_id=?",tenant);
          await audit(actor(row.person_id),tenant,"renewal_stopped",{type:"subscription",id:row.subscription_id},{});
        });
      }else if(live&&b.action==="studio"){
        const term=account.state==="active"&&await current(tenant);
        if(!term)throw E.forbidden("No active subscription term");
        return json(await liveStore.saveCheck(tenant,row.person_id,term,b));
      }else if(live&&b.action==="rotate"){
        if(account.state!=="active"||!await current(tenant))throw E.forbidden("No active subscription term");
        return tx(async()=>{
          await run("UPDATE api_keys SET status='revoked' WHERE tenant_id=? AND label='Workspace API'",tenant);
          const key=await issueKey(db,env,{tenantId:tenant,identityId:row.person_id,scopes:["igl.read","igl.write","igl.execute"],label:"Workspace API",jurisdiction:"US"});
          await audit(actor(row.person_id),tenant,"workspace_key_issued",{type:"key",id:key.id},{});
          return json({tenantId:tenant,apiKey:key.secret,baseUrl:env.RUNTIME_LOCAL_ISSUER+"/v1"});
        });
      }else if(!["signup","status","workspace","cancel"].includes(b.action))throw E.badRequest("Unknown action");
      row=await ownerRow(owner);
      const term=account.state==="active"?await current(tenant):null;
      if(b.action==="workspace"){
        if(!term)throw E.forbidden("No active subscription term");
        const {token}=await mintToken(signer,{tenantId:tenant,keyId:row.client_id,identityId:row.person_id,
          issuer:env.RUNTIME_LOCAL_ISSUER,scopes:["igl.read"],ttlSec:300});
        const res=await worker.fetch(new Request("http://localhost/v1/identities/me?purpose=identity-introduction",{headers:{
          authorization:"Bearer "+token,"x-igl-tenant-id":tenant}}),env,{waitUntil:p=>p.catch(()=>{})});
        if(!res.ok)throw E.forbidden("Workspace unavailable");
        const person=await res.json();
        return json({tenantId:tenant,receiptId:person.governance.receiptId,identityId:person.identityId,plan:plan.id,monthlyAdmissions:plan.monthlyAdmissions});
      }
      return json({state:row.state,...(edgeTest&&b.action==="status"&&row.state==="review"?{review:await review(row,plan)}:{}),email:c.email,planId:plan.id,amountMinor:plan.amountMinor,
        active:!!term,...(live?{privacyUrl:liveStore.privacy}:{}),testCycles:plan.testCycles,paidThrough:term?.end_at,termsUrl:terms,applicationId:application});
    });
  };
}
