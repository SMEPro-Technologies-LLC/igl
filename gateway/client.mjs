// IGL-side client for IOS+, ID-ME.AI and other orchestrators.
// It never obtains connector credentials, never approves, and never retries writes.
export class RuntimeClient {
  constructor({baseUrl,tenantId,accessToken,fetcher=fetch,test=false}){
    const u=new URL(baseUrl);
    if((u.protocol!=="https:"&&!(test&&u.protocol==="http:"&&u.hostname==="127.0.0.1"))||u.username||u.password||u.search||u.hash||u.pathname!=="/"||typeof tenantId!=="string"||!tenantId||typeof accessToken!=="function")throw new Error("Invalid runtime client configuration");
    this.baseUrl=u;this.tenantId=tenantId;this.accessToken=accessToken;this.fetcher=fetcher;
  }
  async request(method,path,body,idempotencyKey){
    const url=new URL(path,this.baseUrl);
    if(url.origin!==this.baseUrl.origin||url.search||url.hash||!/^\/v1\/executions(?:\/[a-f0-9-]{36}(?:\/(?:grant|dispatch|verify|context))?)?$/i.test(url.pathname))throw new Error("Unapproved runtime client path");
    const token=await this.accessToken();
    if(typeof token!=="string"||!token)throw new Error("Access token unavailable");
    const response=await this.fetcher(url,{method,redirect:"error",signal:AbortSignal.timeout(90_000),headers:{authorization:"Bearer "+token,"x-igl-tenant-id":this.tenantId,"content-type":"application/json",...(idempotencyKey?{"idempotency-key":idempotencyKey}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const value=await response.json();
    if(!response.ok){const error=new Error(value.detail||"IGL request failed");error.status=response.status;throw error;}
    return value;
  }
  path(executionId){if(typeof executionId!=="string"||!/^[a-f0-9-]{36}$/i.test(executionId))throw new Error("Invalid execution ID");return "/v1/executions/"+executionId;}
  propose(operation,idempotencyKey){if(typeof idempotencyKey!=="string"||!idempotencyKey)throw new Error("Stable idempotency key required");return this.request("POST","/v1/executions",operation,idempotencyKey);}
  status(id){return this.request("GET",this.path(id));}
  async dispatchApproved(id){
    const path=this.path(id),{grant}=await this.request("POST",path+"/grant",{});
    // No automatic retries, even when the result is uncertain.
    return this.request("POST",path+"/dispatch",{grant});
  }
  verify(id){return this.request("POST",this.path(id)+"/verify",{});}
  context(id){return this.request("GET",this.path(id)+"/context");}
}
