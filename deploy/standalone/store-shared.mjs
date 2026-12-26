import {FINIX_VERSION} from "../../platform/ops/src/finix.js";
import {safeEqual} from "../../platform/api/src/lib/crypto.js";
import {E} from "../../platform/api/src/lib/http.js";
const cookie=(name,value,seconds)=>"__Host-"+name+"="+value+"; SameSite=Lax; Path=/; Secure; HttpOnly; Max-Age="+seconds;
const read=(r,name)=>(r.headers.get("cookie")||"").split(/;\s*/).find(s=>s.startsWith("__Host-"+name+"="))?.split("=")[1]||"";
const redirect=(location,value)=>new Response(null,{status:303,headers:{location,"set-cookie":value,"cache-control":"no-store","referrer-policy":"no-referrer"}});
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

export {cookie,read,redirect,database};

export class StoreHook {
  constructor(storage,env,base,target,nickname){
    this.storage=storage;
    this.env=env;
    this.base=base;
    this.target=target;
    this.nickname=nickname;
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
      const res=await fetch(this.base+"/webhooks/"+id,{
        method:"GET",redirect:"error",signal:AbortSignal.timeout(5000),
        headers:{"content-type":"application/json","finix-version":FINIX_VERSION,authorization:"Basic "+btoa(user+":"+pass)}});
      if(!res.ok)return fail("http_"+res.status);
      const wh=await res.json(),events=wh.enabled_events;
      if(wh.id!==id||wh.application!==app||wh.url!==this.target)return fail("binding");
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
    const url=this.target;
    await this.storage.put("hook-pending",true);
    const response=await fetch(this.base+"/webhooks",{method:"POST",redirect:"error",headers:{
      "content-type":"application/json","finix-version":FINIX_VERSION,authorization:"Basic "+btoa(user+":"+pass)},
      body:JSON.stringify({url,nickname:this.nickname,enabled_events:[{entity:"transfer",types:["created","updated"]}]})});
    if(!response.ok){
      if([400,401,403,422].includes(response.status))await this.storage.delete("hook-pending");
      throw E.conflict("Finix webhook rejected ("+response.status+").");
    }
    const wh=await response.json();
    if(wh.application!==app||wh.url!==url||!wh.secret_signing_key||!wh.id||wh.enabled===false)throw E.conflict("Review webhook registration.");
    const hook={id:wh.id,key:wh.secret_signing_key};
    await this.storage.put("hook",hook);
    await this.storage.delete("hook-pending");
    return this.configuredHook();
  }
}
