// Protect /api/store with a dedicated Cloudflare Access application. The
// runtime independently verifies the signed assertion. No billing secrets here.
const result=(status,detail)=>Response.json({detail},{status,headers:{"cache-control":"no-store"}});
export async function onRequestGet({request}){
  const url=new URL(request.url),plan=url.searchParams.get("plan");
  const dest=new URL("/store",url);
  if(["developer","business","account"].includes(plan))dest.searchParams.set("plan",plan);
  return new Response(null,{status:303,headers:{location:dest.href,"cache-control":"no-store"}});
}
export async function onRequestPost({request,env}){
  if(request.headers.get("origin")!==new URL(request.url).origin||
     request.headers.get("content-type")?.split(";")[0]!=="application/json")return result(403,"Use the storefront.");
  const assertion=request.headers.get("cf-access-jwt-assertion");
  if(!assertion)return result(401,"Sign in to continue.");
  try{
    const origin=new URL(env.IGL_STORE_RUNTIME_ORIGIN);
    if(origin.protocol!=="https:"||origin.username||origin.password||origin.pathname!=="/"||origin.search||origin.hash)throw Error();
    const body=await request.text();
    if(body.length>4096)return result(413,"Request too large.");
    const response=await fetch(new URL("/v1/store",origin),{method:"POST",body,redirect:"error",
      headers:{"content-type":"application/json","cf-access-jwt-assertion":assertion}});
    return new Response(response.body,{status:response.status,headers:{"content-type":"application/json","cache-control":"no-store"}});
  }catch{return result(503,"Sandbox checkout is unavailable. Check your account before retrying.");}
}
