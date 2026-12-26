// Optional MCP tools installed only by the standalone runtime. The existing
// identity tools and transport remain in platform/api/src/mcp.js. All actions
// are routed through the *same* gateway checks as REST; there is no second
// policy engine, approval endpoint, connector credential or execution bypass.
import { E, ApiError } from "../platform/api/src/lib/http.js";

const resourceSchema={type:"object",additionalProperties:false,required:["type","id","version"],properties:{type:{type:"string"},id:{type:"string"},version:{type:"string"}}};
const executionId={type:"string",format:"uuid"};
const idSchema={type:"object",additionalProperties:false,required:["executionId"],properties:{executionId}};
const opSchema={type:"object",additionalProperties:false,required:["delegationId","connectorId","action","resource"],properties:{delegationId:{type:"string"},connectorId:{type:"string"},action:{type:"string"},resource:resourceSchema,parameters:{type:"object"}}};
const tools=[
  {name:"request_governed_execution",description:"Register an immutable operation with a stable caller-generated idempotency key. Returns the governance decision; does not execute a destination action.",inputSchema:{type:"object",additionalProperties:false,required:["idempotencyKey","operation"],properties:{idempotencyKey:{type:"string",maxLength:256},operation:opSchema}},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}},
  {name:"get_governed_execution",description:"Get an existing governed execution, approval status and receipt reference. Approved is not executed.",inputSchema:idSchema,annotations:{readOnlyHint:true,openWorldHint:false}},
  {name:"dispatch_governed_execution",description:"Execute an already approved, exact operation through IGL. Potentially changes an enterprise system. Will not approve, modify or create the operation. Never retry after an uncertain response; inspect status instead.",inputSchema:idSchema,annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true}},
  {name:"get_verified_execution_context",description:"Read a permissioned reusable pointer to verified execution evidence. Never grants authority.",inputSchema:idSchema,annotations:{readOnlyHint:true,openWorldHint:false}},
  {name:"verify_governed_execution",description:"Reconcile an uncertain destination outcome. Performs independent read verification and records evidence, never resends the operation.",inputSchema:idSchema,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true}}
];
const isRecord=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const safe=(args,keys)=>{if(!isRecord(args)||Object.keys(args).some(k=>!keys.includes(k))||keys.some(k=>!Object.hasOwn(args,k)))throw E.unprocessable("Unexpected or missing runtime tool arguments");};

export function createRuntimeMcp(gateway,{requireOidc=false}={}){
  return {
    toolsFor(principal){return principal.scopes.includes("igl.execute")&&(!requireOidc||principal.via==="oidc")?tools:[];},
    has(name){return tools.some(t=>t.name===name);},
    async call(h,name,args){
      if(!h.principal.scopes.includes("igl.execute"))throw E.forbidden("Runtime tools require igl.execute");
      const invoke=async(method,path,body,idem)=>{
        // Forward only the verified transport credential and tenant header, never
        // anything from tool arguments posing as an actor or authentication.
        const headers=new Headers({"content-type":"application/json","x-igl-tenant-id":h.principal.tenantId});
        for(const key of ["authorization","x-igl-api-key"])if(h.request.headers.has(key))headers.set(key,h.request.headers.get(key));
        if(idem!==undefined)headers.set("idempotency-key",idem);
        const response=await gateway(new Request(new URL(path,h.url.origin),{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})}));
        if(!response)throw new ApiError(500,"Runtime route unavailable");
        const result=await response.json();
        if(!response.ok)throw new ApiError(response.status,result.title??"Runtime request failed",result.detail);
        return result;
      };
      if(name==="request_governed_execution"){
        safe(args,["idempotencyKey","operation"]);
        if(typeof args.idempotencyKey!=="string"||!args.idempotencyKey.trim()||args.idempotencyKey.length>256||/[\r\n]/.test(args.idempotencyKey))throw E.unprocessable("Invalid idempotency key");
        return invoke("POST","/v1/executions",args.operation,args.idempotencyKey);
      }
      safe(args,["executionId"]);
      if(typeof args.executionId!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.executionId))throw E.unprocessable("Invalid execution ID");
      const path="/v1/executions/"+args.executionId;
      if(name==="get_verified_execution_context")return invoke("GET",path+"/context");
      if(name==="get_governed_execution")return invoke("GET",path);
      if(name==="verify_governed_execution")return invoke("POST",path+"/verify",{});
      if(name==="dispatch_governed_execution"){
        // The grant never enters model-visible output. Issuance and consumption
        // are separate protected requests under the same transport identity.
        const {grant}=await invoke("POST",path+"/grant",{});
        return invoke("POST",path+"/dispatch",{grant});
      }
      throw E.notFound("Unknown governed runtime tool");
    }
  };
}
