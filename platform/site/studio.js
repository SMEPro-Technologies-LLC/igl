import {example,compare} from "./studio-check.js";
const $=id=>document.getElementById(id);
let pending,download,revision=0;
function show(id,step){
  for(const el of document.querySelectorAll("section"))el.hidden=el.id!==id;
  document.querySelectorAll("ol li").forEach((el,i)=>{
    if(i===step)el.setAttribute("aria-current","step");else el.removeAttribute("aria-current");
  });
  $("error").textContent="";
  const title=$(id).querySelector("h1");
  title.tabIndex=-1;title.focus();
}
function clear(){
  revision++;pending=null;
  if(download)URL.revokeObjectURL(download);
  $("paid").querySelector("h1").textContent="Save your check";
  $("download").hidden=true;$("save").hidden=false;
  $("record").value=$("report").value="";$("compare").disabled=true;
  try{sessionStorage.removeItem("studio.start");sessionStorage.removeItem("studio.check")}catch{}
}
async function run(button,fn){
  const version=revision;
  button.disabled=true;$("error").textContent="";
  try{await fn(()=>version===revision)}
  catch(e){if(version===revision)$("error").textContent=e.message||"Try again."}
  finally{if(version===revision)button.disabled=false}
}
for(const el of document.querySelectorAll(".reset"))el.onclick=()=>{clear();show("start",0)};
$("connect").onclick=()=>{clear();show("files",0)};
$("record").onchange=$("report").onchange=()=>{
  $("compare").disabled=!($("report").files.length&&$("record").files.length);
};
function result(r,demo,changed){
  $("mode").textContent=demo?"Example only · November":"Your files · "+r.form+" "+r.period;
  $("headline").textContent=r.problem?"Check this before sending":"The files match";
  $("message").textContent=demo?(changed?"The report shows 152 barrels. The approved copy had 125.":"The report has the same 125 barrels as the approved copy."):
    r.problem||"The report matches the version marked approved in your record.";
  $("what").textContent="Operator "+r.operator+" · "+r.name;
  $("checks").replaceChildren();
  for(const [pass,label] of [[r.match,r.match?"Same file as the record":"File differs from the record"],
      [r.ok,r.ok?"Approval listed for this version by "+r.by:"Approval missing or inconsistent"],
      [r.chain,r.chain?"History marked intact by WellReporter":"Check the filing history"],
      ...(r.issues?[[false,"Rejection or errors listed"]]:[])]){
    const row=document.createElement("li");
    row.textContent=(pass?"✓  ":"!  ")+label;row.className=pass?"":"bad";$("checks").append(row);
  }
  const next=$("next");
  next.textContent=demo?(changed?"Try the approved copy":"Use my files →"):
    r.problem?"Choose files again":"Get a signed receipt →";
  next.onclick=demo&&changed?()=>demoRun(next,false):demo||r.problem?()=>$("connect").click():
    ()=>run(next,async current=>{
      pending={record:r.record,file:r.file,approved:r.approved};
      await offer(current);
    });
  show("result",1);
}
function demoRun(b,changed){
  clear();run(b,async current=>{const r=await example(changed);if(current())result(r,true,changed)});
}
$("try").onclick=()=>demoRun($("try"),true);
$("compare").onclick=()=>run($("compare"),async current=>{
  const rec=$("record").files[0],report=$("report").files[0];
  const r=await compare(rec,report);
  if(current()&&rec===$("record").files[0]&&report===$("report").files[0])result(r,false);
});
async function api(action,fields={}){
  const res=await fetch("/store/session",{method:"POST",headers:{"content-type":"application/json"},
    redirect:"error",cache:"no-store",body:JSON.stringify({action,...fields})});
  if(res.status===401&&action==="status")return null;
  if(!res.ok)throw Error("We couldn’t confirm access. Check My account before paying again.");
  return res.json();
}
async function offer(current,returning=false){
  const status=await api("status");
  if(!current())return;
  if(status?.active===true){
    $("owner").textContent="Signed in as "+status.email+" · "+status.planId+".";
    show("paid",3);return;
  }
  if(returning)throw Error("We couldn’t confirm activation. Open My account to check payment. Don’t pay again.");
  const ready=await (await fetch("/store/ready",{cache:"no-store"})).json();
  if(!current())return;
  if(!ready.checkout||!ready.webhook||!ready.login||!ready.finix)
    throw Error("Checkout is paused. Your free check is complete.");
  const existing=status&&!["signup","new"].includes(status.state);
  $("mode").textContent="Optional · IGL Developer";
  $("headline").textContent=existing?"Check your subscription":"Keep a signed receipt";
  $("message").textContent=existing?"Check My account before paying again.":"Already subscribed? Sign in to use your plan. New subscriptions cost $99 USD today and monthly until canceled. Cancel in My account before renewal.";
  $("what").textContent="Only file fingerprints go to IGL when you save. You’ll review the price before paying.";
  $("checks").replaceChildren();
  const button=$("next");
  button.textContent=existing?"My account":status?"Continue to checkout →":"Continue with GitHub →";
  button.onclick=()=>run(button,async()=>{
    if(existing){location.assign("/store?plan=account");return}
    try{
      sessionStorage.setItem("studio.check",JSON.stringify({...pending,until:Date.now()+3600000}));
      sessionStorage.setItem("studio.start",String(Date.now()));
    }catch{throw Error("Allow tab storage to return here after sign-in. No payment was started.")}
    location.assign(status?"/store?plan=developer":"/store/login?plan=developer");
  });
  show("result",2);
}
$("save").onclick=()=>run($("save"),async current=>{
  const signed=await api("studio",pending);
  if(!current())return;
  if(!signed.signature||signed.authorityDecision?.file!==pending.file||signed.authorityDecision.record!==pending.record)
    throw Error("Receipt unavailable. Please try again.");
  download=URL.createObjectURL(new Blob([JSON.stringify(signed,null,2)],{type:"application/json"}));
  $("download").href=download;$("download").download="IGL-"+signed.receiptId+".json";
  $("download").hidden=false;$("save").hidden=true;
  $("owner").textContent="Saved. Download your receipt and keep it with your files.";
  $("paid").querySelector("h1").textContent="Your receipt is ready";
  $("download").focus();
});
if(location.hash==="#return"){
  history.replaceState(null,"","/studio");
  let saved;
  try{saved=JSON.parse(sessionStorage.getItem("studio.check"));sessionStorage.removeItem("studio.check")}catch{}
  if(saved?.until>Date.now()&&saved.file===saved.approved&&[saved.file,saved.record].every(x=>/^[0-9a-f]{64}$/.test(x))){
    pending={record:saved.record,file:saved.file,approved:saved.approved};
    run($("connect"),current=>offer(current,true));
  }else $("error").textContent="Check My account for payment status. Select your files again to get a receipt.";
}
