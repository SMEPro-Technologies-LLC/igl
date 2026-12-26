"use strict";
const live=document.currentScript?.dataset?.live==="true" && location.origin==="https://id-me.ai";
const el=id=>document.getElementById(id);
const choice=new URLSearchParams(location.search).get("plan");
const names={developer:"Developer",business:"Business"};
let busy=false,timer,loaded=false;
async function send(action,fields={}){
  const r=await fetch(live?"/store/session":"/api/store",{method:"POST",redirect:"error",headers:{"content-type":"application/json"},
    body:JSON.stringify({action,...fields})});
  const data=await r.json();
  if(!r.ok)throw Error(r.status===401?"Sign in again through My account.":data.detail||"Check your account before trying again.");
  return data;
}
async function run(fn){
  if(busy)return;
  clearTimeout(timer);
  busy=true;
  el("notice").textContent="";
  document.querySelectorAll("button").forEach(b=>b.disabled=true);
  try{await fn();}
  catch(e){
    el("notice").textContent=(e instanceof TypeError || e instanceof SyntaxError) ?
      "Checkout is unavailable. Sign in through My account to check your status.":e.message;
    el("refresh").hidden=false;
    el("refresh").textContent="Check account";
  }finally{busy=false;document.querySelectorAll("button").forEach(b=>b.disabled=false);}
}
function payment(data){
  const box=el("payment-form");
  if(live)el("billing-name").hidden=false;
  el("consent").checked=false;
  el("terms").href=data.termsUrl;
  el("agreement").hidden=false;
  el("price").textContent="$"+data.amountMinor/100+(data.testCycles===1?" USD for one month with no renewal":" USD today and every month until I cancel in My account");
  el("consent").onchange=()=>{
    if(live&&el("consent").checked&&(!el("first").value.trim()||!el("last").value.trim())){
      el("notice").textContent="Enter your first and last name before continuing.";
      el("consent").checked=false;return;
    }
    el("notice").textContent="";
    box.hidden=!el("consent").checked;
    if(loaded||box.hidden)return;
    loaded=true;
    const sdk=document.createElement("script");
    sdk.src="https://js.finix.com/v/2/finix.js";
    sdk.onerror=()=>{
      loaded=false;
      box.hidden=true;
      el("consent").checked=false;
      el("notice").textContent="Finix could not load. Check your connection and confirm again.";
    };
    sdk.onload=()=>window.Finix.PaymentForm("payment-form",live?"prod":"sandbox",data.applicationId,{
      paymentMethods:["card"],submitLabel:data.testCycles===1?"Test one billing cycle":"Start monthly subscription",
      onSubmit(error,result){
        if(error||!result?.data?.id||!el("consent").checked){
          el("notice").textContent="Check the card and monthly authorization.";return;
        }
        run(async()=>{
          el("consent").checked=false;
          box.hidden=true;
          el("agreement").hidden=true;
          el("heading").textContent="Confirming your subscription…";
          render(await send("subscribe",{token:result.data.id,...(live?{firstName:el("first").value,lastName:el("last").value,privacyUrl:data.privacyUrl}:{}),consent:true,termsUrl:data.termsUrl,
            planId:data.planId,amountMinor:data.amountMinor,testCycles:data.testCycles}));
        });
      }
    });
    document.head.append(sdk);
  };
}
function render(d){
  // Only a verified active term returns a Studio checkout to the same tab.
  if(live&&d.active&&choice==="developer"){
    try{
      const started=Number(sessionStorage.getItem("studio.start"));
      if(started>0&&Math.abs(Date.now()-started)<3600000){
        sessionStorage.removeItem("studio.start");
        location.replace("/studio#return");
        return;
      }
    }catch{}
  }
  if(live){
    el("billing-name").hidden=true;
    el("rotate").hidden=!d.active;
    el("key").textContent="";el("key").hidden=true;
  }
  for(const id of ["signup","agreement","payment-form","open","refresh","cancel","workspace"])el(id).hidden=true;
  el("refresh").onclick=refresh;
  el("refresh").textContent="Check account";
  const name=names[d.planId||choice],title=el("heading"),detail=el("detail");
  const step=s=>el("step").textContent=(live?"":"Sandbox · ")+s;
  if(d.state==="new"||(d.state==="signup"&&names[choice]&&choice!==d.planId)){
    const name=names[choice];
    if(!name){location.replace("/store");return;}
    step("2 of 3 · Sign up");title.textContent="Set up "+name;
    detail.textContent="Signed in as "+d.email;
    if(d.state==="signup"){
      el("signup").elements.organization.closest("label").hidden=true;
      el("signup").elements.organization.disabled=true;
      el("signup").querySelector("button").textContent="Switch to "+name+" →";
    }
    el("signup").hidden=false;
    return;
  }
  if(d.state==="signup"){
    step(live?"3 of 3 · Payment":"3 of 3 · Test payment");title.textContent=name+" · $"+d.amountMinor/100+(d.testCycles===1?" for one test cycle":" per month");
    detail.textContent="Finix handles your card details. Your workspace opens after payment is verified.";
    payment(d);return;
  }
  step(name+" · "+d.email);
  const canceled=d.state==="canceled";
  el("cancel").hidden=d.testCycles===1||!["active","pending"].includes(d.state);
  if(d.active){
    title.textContent="Your workspace is active.";
    detail.textContent=(d.testCycles===1?"No automatic renewal. ":canceled?"Renewal canceled. ":"")+"Paid through "+new Date(d.paidThrough).toLocaleString()+".";
    el("open").hidden=false;
  }else if(canceled){
    title.textContent="Renewal canceled.";detail.textContent="There is no active paid term.";
  }else if(["creating","review"].includes(d.state)){
    title.textContent="We’re checking your subscription.";
    detail.textContent=d.review?.message||"Please contact billing help before trying another payment.";
    if(d.review?.resume&&d.testCycles===1&&d.amountMinor===9900){
      el("refresh").textContent="Continue $99 test with saved test card";
      el("refresh").onclick=()=>{
        if(!confirm("Authorize the same $99 USD sandbox order for one month with no renewal?"))return;
        el("refresh").onclick=refresh;
        run(async()=>render(await send("resume",{amountMinor:9900,testCycles:1,termsUrl:d.termsUrl,consent:true})));
      };
    }
    el("refresh").hidden=false;
  }else{
    title.textContent="Waiting for a verified payment.";
    detail.textContent="You can leave this page and return through My account. If your payment failed, contact billing help.";
    el("refresh").hidden=false;
    timer=setTimeout(refresh,15000);
  }
}
function refresh(){return run(async()=>render(await send("status")));}
el("refresh").onclick=refresh;
el("signup").onsubmit=e=>{
  e.preventDefault();
  run(async()=>render(await send("signup",{planId:choice,organization:el("signup").elements.organization.value.trim()})));
};
el("cancel").onclick=()=>{
  if(confirm("Stop monthly payments? You keep access for the rest of any paid period."))run(async()=>render(await send("cancel")));
};
el("open").onclick=()=>run(async()=>{
  const w=await send("workspace");
  el("workspace").textContent="Identity verified. Workspace "+w.tenantId+" · "+w.monthlyAdmissions.toLocaleString()+" monthly operations · Signed receipt "+w.receiptId;
  el("workspace").hidden=false;
});
if(live){
  el("logout").onclick=()=>run(async()=>{await send("logout");location.replace("/store");});
  el("rotate").onclick=()=>run(async()=>{
    if(!confirm("Issue a workspace key? Your previous workspace API key will stop working immediately."))return;
    const d=await send("rotate");
    el("key").textContent="Save this key securely. It is shown once.\nAPI "+d.baseUrl+"\nTenant "+d.tenantId+"\nKey "+d.apiKey;
    el("key").hidden=false;
  });
}
if(["developer","business","account"].includes(choice)){
  el("plans").hidden=true;el("account").hidden=false;
  refresh();
}
