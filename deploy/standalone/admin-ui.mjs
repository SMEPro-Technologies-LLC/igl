/* global document, window */
const byId=id=>document.getElementById(id);
let session=null, generation=0;
const status=message=>{byId("status").textContent=message;};
const clear=()=>{byId("content").replaceChildren();byId("manage").hidden=true;};
const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;};
async function api(method,path,body){
  if(!session)throw new Error("Connect first");
  const active=session;
  const response=await fetch(path,{method,redirect:"error",headers:{"authorization":"Bearer "+active.token,"x-igl-tenant-id":active.tenant,"content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
  if(session!==active)throw new Error("Session changed");
  const result=await response.json();if(!response.ok)throw new Error(result.detail||"Request not permitted");
  return result;
}
function displayList(target,title,items,titleFor,extra){
  target.append(el("h2",title));
  if(!items.length)target.append(el("p","No records."));
  for(const item of items){
    const details=el("details",undefined,"panel");details.append(el("summary",titleFor(item)),el("pre",JSON.stringify(item,null,2)));
    if(extra)extra(details,item);
    target.append(details);
  }
}
async function overview(){
  const g=++generation;clear();status("Loading tenant administration…");
  try{
    const data=await api("GET","/v1/runtime/admin");if(g!==generation)return;
    const target=byId("content"),metrics=el("div",undefined,"metrics");
    for(const item of data.counts){const cell=el("div",undefined,"metric");cell.append(el("strong",item.count),el("span",item.status.replaceAll("_"," ")));metrics.append(cell);}
    target.append(metrics);
    displayList(target,"Installed connectors",data.connectors,x=>x.id+" — "+x.action);
    displayList(target,"Versioned policies",data.policies,x=>x.name+" · "+x.version+" · "+x.effect);
    displayList(target,"Delegations",data.delegations,x=>x.action+" · "+x.id,(node,item)=>{
      if(item.revokedAt)return;const b=el("button","Revoke delegation","danger");b.onclick=async()=>{if(!window.confirm("Revoke this exact delegation?"))return;try{b.disabled=true;await api("POST","/v1/delegations/"+encodeURIComponent(item.id)+"/revoke",{});await overview();}catch(error){status(error.message);b.disabled=false;}};node.append(b);
    });
    displayList(target,"Agent and service identities",data.agents,x=>x.displayName+" · "+x.status);
    displayList(target,"API credential records",data.keys,x=>x.clientId+" · "+x.status,(node,item)=>{
      if(item.status!=="active")return;const b=el("button","Revoke credential","danger");b.onclick=async()=>{if(!window.confirm("Revoke this credential? It may terminate your current session."))return;try{b.disabled=true;await api("POST","/admin/keys/revoke",{clientId:item.clientId});await overview();}catch(error){status(error.message);b.disabled=false;}};node.append(b);
    });
    displayList(target,"Recent executions",data.executions,x=>x.status+" · "+x.executionId);
    byId("manage").hidden=false;status("Connected to tenant "+data.tenantId+".");
  }catch(error){if(g===generation)status(error.message);}
}
async function review(){
  const g=++generation;clear();status("Loading your approval queue…");
  try{
    const data=await api("GET","/v1/runtime/review-queue");if(g!==generation)return;
    displayList(byId("content"),"Awaiting your approval",data.items,x=>x.operation.action+" · "+x.operation.resource.id+" · "+x.operation.resource.version,(node,item)=>{
      const actions=el("div",undefined,"actions");
      for(const decision of ["approve","reject"]){
        const b=el("button",decision==="approve"?"Approve exact operation":"Reject",decision==="reject"?"danger":"");
        b.onclick=async()=>{if(!window.confirm(decision+" this exact request and policy hash?"))return;try{b.disabled=true;await api("POST","/v1/executions/"+encodeURIComponent(item.executionId)+"/approve",{decision,requestHash:item.requestHash,policyHash:item.policyHash});await review();}catch(error){status(error.message);b.disabled=false;}};actions.append(b);
      }
      node.append(actions);
    });status("Queue loaded. Approval does not submit or dispatch an operation.");
  }catch(error){if(g===generation)status(error.message);}
}
byId("session").onsubmit=event=>{event.preventDefault();session={tenant:byId("tenant").value.trim(),token:byId("token").value.trim()};byId("token").value="";overview();};
byId("disconnect").onclick=()=>{session=null;generation++;byId("token").value="";byId("tenant").value="";clear();status("Disconnected.");};
byId("overview").onclick=overview;byId("review").onclick=review;
// Guided operator onboarding; platform credentials never leave the Runtime console.
function provisionWizard(target,plans,mode,g){
  const box=el("section",undefined,"panel"), form=el("form",undefined,"provision-wizard");
  const heading=el("h2","Set up a customer"), step=el("p","Step 1 of 3 · Choose a plan");
  const label=(name,input)=>{const l=el("label",name);l.append(input);return l;};
  const name=el("input"),customer=el("input"),jurisdiction=el("input"),choice=el("select"),license=el("textarea");
  name.required=true;name.autocomplete="organization";customer.required=mode!=="licensed";customer.autocomplete="off";
  jurisdiction.required=true;jurisdiction.value="US";jurisdiction.maxLength=8;license.required=mode==="licensed";license.rows=5;
  for(const p of plans.filter(x=>x.id!=="sandbox")){
    const opt=el("option",p.id.replaceAll("-"," ")+" — "+(p.amountMinor/100).toLocaleString("en-US",{style:"currency",currency:p.currency})+"/"+p.interval);opt.value=p.id;choice.append(opt);
  }
  const inputs=el("div",undefined,"wizard-fields");
  inputs.append(label("Organization name",name),label("Jurisdiction",jurisdiction));
  if(mode==="licensed")inputs.append(label("Issued private license",license));
  else inputs.append(label("Customer reference (from verified signup)",customer),label("Subscription",choice));
  const review=el("div"),result=el("div"),next=el("button","Next"),back=el("button","Back","secondary");
  back.type="button";back.hidden=true;review.hidden=true;result.hidden=true;
  form.append(inputs,review,result,back,next);box.append(heading,step,form);target.prepend(box);
  let stage=1,body,key,sending=false;
  function edit(){stage=1;inputs.hidden=false;review.hidden=true;result.hidden=true;back.hidden=true;next.hidden=false;next.textContent="Next";step.textContent="Step 1 of 3 · Choose a plan";}
  back.onclick=()=>{if(!sending)edit();};
  form.onsubmit=async event=>{
    event.preventDefault();if(g!==generation||!session||sending)return;
    try{
      if(stage===1){
        body={name:name.value.trim(),jurisdiction:jurisdiction.value.trim(),...(mode==="licensed"?{license:JSON.parse(license.value)}:{customerRef:customer.value.trim(),planId:choice.value})};
        if(!body.name||!body.jurisdiction||(mode!=="licensed"&&!body.customerRef))throw new Error("Complete the customer details");
        key=window.crypto.randomUUID();inputs.hidden=true;review.hidden=false;back.hidden=false;
        review.replaceChildren(el("h3",body.name),el("p",mode==="licensed"?"Install a verified private license on this Runtime.":choice.selectedOptions[0].textContent),el("p",mode==="licensed"?"The license must match this installation.":"Create the tenant and invoice. Paid execution remains locked until settlement is verified."));
        stage=2;step.textContent="Step 2 of 3 · Review";next.textContent="Create workspace";return;
      }
      sending=true;next.disabled=true;back.disabled=true;const active=session;
      const response=await fetch("/v1/commercial/provision",{method:"POST",redirect:"error",headers:{"authorization":"Bearer "+active.token,"x-igl-tenant-id":active.tenant,"content-type":"application/json","idempotency-key":key},body:JSON.stringify(body)});
      const out=await response.json();if(session!==active||g!==generation)return;
      if(!response.ok)throw new Error(out.detail||"Provisioning failed");
      stage=3;review.hidden=true;next.hidden=true;back.hidden=true;result.hidden=false;step.textContent="Step 3 of 3 · Workspace created";
      const credential=el("pre",[ "Tenant ID: "+out.tenantId, "Client ID: "+out.clientId, out.apiKey?"Initial API key: "+out.apiKey:"Initial key not returned on replay." ].join("\n"));
      result.replaceChildren(el("h3","Workspace ready for configuration"),el("p",out.billing?.status==="open"?"Payment verification is required before protected execution.":"Configure identities, policies and connectors before execution."),credential,el("p","Transfer the initial key to approved secret storage; it will not be shown again."));
      if(out.billing?.invoiceId)result.append(el("p","Invoice: "+out.billing.invoiceId));
      const connect=el("button","Manage customer","secondary");connect.type="button";
      connect.onclick=()=>{if(g!==generation||session!==active)return;session={tenant:out.tenantId,token:active.token};byId("tenant").value=out.tenantId;commercial();};result.append(connect);
      status("Workspace created. No protected execution was authorized by provisioning.");
    }catch(error){status(error.message);}finally{sending=false;next.disabled=false;back.disabled=false;}
  };
}
function invoiceCheckout(node,invoice,g){
  if(invoice.status!=="open"||!["developer","business"].includes(invoice.plan_id))return;
  const path="/v1/commercial/invoices/"+encodeURIComponent(invoice.id)+"/finix/";
  const actions=el("div",undefined,"actions"),start=el("button","Start Finix test checkout"),check=el("button","Check payment","secondary");
  const note=el("p","Sandbox only. No live payment or automatic renewal.");
  const link=el("a","Open secure Finix checkout");link.target="_blank";link.rel="noopener noreferrer";link.hidden=true;
  let watching=false,busy=false;
  const submit=async action=>{
    if(g!==generation||busy)return;
    busy=true;start.disabled=true;check.disabled=true;
    try{
      const result=await api("POST",path+action,{});
      if(g!==generation)return;
      if(result.status==="paid"){await commercial();return;}
      if(result.checkoutUrl){
        link.href=result.checkoutUrl;link.hidden=false;start.hidden=true;
        note.textContent="Complete the sandbox payment in Finix. Return here to verify it.";
      }else note.textContent="Waiting for Finix to confirm payment.";
    }catch(error){if(g===generation)note.textContent=error.message;}
    finally{busy=false;start.disabled=false;check.disabled=false;}
  };
  start.onclick=()=>submit("checkout");check.onclick=()=>submit("verify");
  link.onclick=()=>{
    if(watching)return;
    watching=true;
    window.addEventListener("focus",()=>{watching=false;submit("verify");},{once:true});
  };
  actions.append(start,link,check);node.append(note,actions);
}
async function commercial(){
  const g=++generation;clear();status("Loading commercial account…");
  try{
    const plans=await api("GET","/v1/commercial/plans");if(g!==generation)return;
    const target=byId("content");
    displayList(target,"Commercial plans",plans.plans,x=>x.id+" · "+(x.amountMinor/100).toLocaleString("en-US",{style:"currency",currency:x.currency})+"/"+x.interval);
    let canManage=false,canProvision=false;
    try {
      const data=await api("GET","/v1/commercial/account");if(g!==generation)return;
      canManage=data.canManageCommercial===true;
      displayList(target,"Tenant account",[data.account],x=>x.customer_ref+" · "+x.state);
      displayList(target,"Execution entitlement",data.effective?[data.effective]:[],x=>x.planId);
      displayList(target,"Monthly usage",[data.usage],x=>x.period+" · "+x.admitted+" admitted / "+x.verified+" verified");
      displayList(target,"Invoices",data.invoices,x=>x.id+" · "+x.status+" · "+(x.amount_minor/100).toLocaleString("en-US",{style:"currency",currency:x.currency}),data.finixCheckout==="sandbox"?(node,invoice)=>invoiceCheckout(node,invoice,g):undefined);
      displayList(target,"Deployments",data.deployments,x=>x.id+" · "+x.status);
      displayList(target,"Issued licenses",data.licenses,x=>x.id+" · expires "+new Date(x.expires_at).toISOString());
      if(data.installedLicense)displayList(target,"Installed private license",[data.installedLicense],x=>x.licenseId);
    }catch(error){target.append(el("p",error.message));}
    try{const accounts=await api("GET","/v1/commercial/accounts");if(g!==generation)return;canManage=true;canProvision=true;displayList(target,"Commercial tenants",accounts.accounts,x=>x.name+" · "+x.state);}catch{/* Only the platform tenant can list customers. */}
    if(g!==generation)return;
    if(!canManage){status("Commercial account loaded.");return;}
    if(canProvision){const capability=await api("GET","/v1/runtime/capabilities");if(g!==generation)return;provisionWizard(target,plans.plans,capability.commercialMode,g);}
    // These operations are authenticated and access-controlled by the server.
    // Tenant admins may read their account, but cannot grant entitlements.
    const form=el("form"), select=el("select"), fields=el("textarea");fields.rows=8;fields.spellcheck=false;
    const ops={
      "Provision tenant":["/v1/commercial/provision",{name:"",customerRef:"",planId:"developer"}],
      "Adopt existing tenant":["/v1/commercial/adopt",{customerRef:"",planId:"business"}],
      "Renew / change next term":["/v1/commercial/renew",{planId:"business"}],
      "Suspend or reactivate":["/v1/commercial/state",{state:"suspended"}],
      "Register private deployment":["/v1/commercial/deployments",{deploymentId:"",fingerprint:""}],
      "Record external payment":["/v1/commercial/invoices/:id/settle",{eventRef:"",amountMinor:0,currency:"USD"}],
      "Record external reversal":["/v1/commercial/invoices/:id/reverse",{eventRef:"",amountMinor:0,currency:"USD"}],
      "Void unpaid invoice":["/v1/commercial/invoices/:id/void",{}],
      "Issue private license":["/v1/commercial/deployments/:id/license",{}],
      "Revoke future license issuance":["/v1/commercial/deployments/:id/revoke",{}],
      "Install renewed private license":["/v1/commercial/license",{license:{}}]
    };
    for(const name of Object.keys(ops)){const o=el("option",name);o.value=name;select.append(o);}
    const ref=el("input");ref.placeholder="Invoice or deployment ID (when required)";ref.autocomplete="off";
    const idem=el("input");idem.placeholder="Stable provisioning request reference";idem.autocomplete="off";
    const result=el("pre");const submit=el("button","Submit platform-admin operation");submit.type="submit";
    const change=()=>{fields.value=JSON.stringify(ops[select.value][1],null,2);ref.hidden=!ops[select.value][0].includes(":id");idem.hidden=select.value!=="Provision tenant";result.textContent="";};
    select.onchange=change;change();
    form.append(el("h2","Commercial platform administration"),el("p","Use a platform credential and the target tenant ID. Provision new customers from the platform tenant. Payments must be independently reconciled before recording; no cards or processor secrets."),select,ref,idem,fields,submit,result);
    form.onsubmit=async event=>{
      event.preventDefault();if(!session||g!==generation)return;
      try{
        const active=session,body=JSON.parse(fields.value);let path=ops[select.value][0];
        if(path.includes(":id")){if(!ref.value.trim())throw new Error("Enter the invoice or deployment ID");path=path.replace(":id",encodeURIComponent(ref.value.trim()));}
        if(!window.confirm("Submit this exact commercial operation?"))return;
        submit.disabled=true;
        const headers={"authorization":"Bearer "+active.token,"x-igl-tenant-id":active.tenant,"content-type":"application/json"};
        if(select.value==="Provision tenant"){if(!idem.value.trim())throw new Error("Enter a stable provisioning request reference");headers["idempotency-key"]=idem.value.trim();}
        const response=await fetch(path,{method:"POST",redirect:"error",headers,body:JSON.stringify(body)});
        if(session!==active||g!==generation)return;
        const out=await response.json();if(!response.ok)throw new Error(out.detail||"Operation rejected");
        result.textContent=JSON.stringify(out,null,2);status("Operation succeeded. Copy any one-time credential to approved secret storage; it will not be returned again.");
      }catch(error){status(error.message);}finally{submit.disabled=false;}
    };
    target.append(form);status("Commercial information loaded. Controls are enforced by the server.");
  }catch(error){if(g===generation)status(error.message);}
}
byId("commercial").onclick=commercial;
const templates={agent:{type:"agent",displayName:""},policy:{name:"",version:"1",effect:"conditional",status:"active",rule:{actions:[],resourceTypes:[],approvals:[]}},delegation:{principalId:"",agentId:"",connectorId:"",action:"",resourceType:"",resourceId:"",scopes:[],expiresAt:""}};
function template(){byId("payload").value=JSON.stringify(templates[byId("kind").value],null,2);}
byId("kind").onchange=template;template();
byId("mutation").onsubmit=async event=>{event.preventDefault();try{const body=JSON.parse(byId("payload").value);if(!window.confirm("Submit this governance configuration?"))return;await api("POST",({policy:"/v1/policies",delegation:"/v1/delegations",agent:"/v1/identities"})[byId("kind").value],body);await overview();}catch(error){status(error.message);}};
