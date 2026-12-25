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
const templates={agent:{type:"agent",displayName:""},policy:{name:"",version:"1",effect:"conditional",status:"active",rule:{actions:[],resourceTypes:[],approvals:[]}},delegation:{principalId:"",agentId:"",connectorId:"",action:"",resourceType:"",resourceId:"",scopes:[],expiresAt:""}};
function template(){byId("payload").value=JSON.stringify(templates[byId("kind").value],null,2);}
byId("kind").onchange=template;template();
byId("mutation").onsubmit=async event=>{event.preventDefault();try{const body=JSON.parse(byId("payload").value);if(!window.confirm("Submit this governance configuration?"))return;await api("POST",({policy:"/v1/policies",delegation:"/v1/delegations",agent:"/v1/identities"})[byId("kind").value],body);await overview();}catch(error){status(error.message);}};
