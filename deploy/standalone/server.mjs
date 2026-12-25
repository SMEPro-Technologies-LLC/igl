// Runs the existing Cloudflare Worker request handler on a standalone Node process.
// The protected gateway is intercepted only here; hosted routes remain compatible.
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import worker from "../../platform/api/src/index.js";
import { loadSigner } from "../../platform/api/src/lib/crypto.js";
import { problem, ApiError, uuid, json } from "../../platform/api/src/lib/http.js";
import { openDatabase } from "./sqlite.mjs";
import { loadConnectors } from "../../gateway/connectors.mjs";
import { createGateway } from "../../gateway/service.mjs";
import { createRuntimeMcp } from "../../gateway/mcp.mjs";

export async function startRuntime({ env: config = process.env, dbPath = config.IGL_DATABASE || "./data/igl.sqlite", port = Number(config.PORT || 8801), host = config.HOST || "127.0.0.1", test = false, proof } = {}) {
  if (!["production","sandbox"].includes(config.IGL_ENV)) throw new Error("Set IGL_ENV=production or sandbox");
  const hostPrivate = host==="127.0.0.1" || host==="::1";
  if (!hostPrivate && config.IGL_BEHIND_TLS_PROXY!=="1") throw new Error("Non-loopback bind requires IGL_BEHIND_TLS_PROXY=1 and a trusted TLS reverse proxy");
  const signingPem = config.SIGNING_KEY_FILE ? readFileSync(config.SIGNING_KEY_FILE,"utf8") : config.SIGNING_KEY_PEM;
  const bootstrap = config.BOOTSTRAP_TOKEN_FILE ? readFileSync(config.BOOTSTRAP_TOKEN_FILE,"utf8").trim() : config.BOOTSTRAP_TOKEN;
  if(config.IGL_ENV==="production" && (!signingPem || typeof bootstrap!=="string" || bootstrap.length<32)) throw new Error("Production requires a persistent Ed25519 signing key and bootstrap secret >=32 characters");
  if(dbPath!==":memory:")mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
  const {sqlite,db}=openDatabase(dbPath);
  const env={...config,DB:db,SIGNING_KEY_PEM:signingPem,BOOTSTRAP_TOKEN:bootstrap};
  const signer=await loadSigner(env,db);
  // Provider contract remains unverified for id-me.ai; no use of that adapter in standalone protected execution.
  if (!test && config.IGL_CONNECTORS_FILE && process.env.PROOFING_PROVIDER!=="custom-http") throw new Error("Protected connectors require a reviewed custom-http subject-proofing provider");
  const connectors=loadConnectors(config.IGL_CONNECTORS_FILE,{test,env:config});
  const gateway=createGateway({sqlite,db,env,signer,connectors,catalogPath:config.IGL_CATALOG_FILE,proof});
  const pending=new Set();
  const ctx={runtimeMcp:createRuntimeMcp(gateway),waitUntil(promise){const p=Promise.resolve(promise);pending.add(p);p.catch(()=>console.error("Background task failed")).finally(()=>pending.delete(p));}};
  const server=createServer({requestTimeout:30_000,headersTimeout:10_000,maxHeaderSize:16_384},async (req,res)=>{
    const requestId=uuid(); let response;
    try {
      const parts=[]; let length=0;
      for await(const chunk of req){length+=chunk.length;if(length>1_000_000)throw new ApiError(413,"Payload too large","Body exceeds 1 MB");parts.push(chunk);}
      // Do not trust Host or proxy forwarding headers as identity or routing authority.
      const url=new URL(req.url,"http://localhost");
      if(url.origin!=="http://localhost")throw new ApiError(400,"Invalid request target","Use an origin-form request");
      const request=new Request(url,{method:req.method,headers:req.headers,body:["GET","HEAD"].includes(req.method)?undefined:Buffer.concat(parts)});
      if(request.method==="GET"&&url.pathname==="/v1/runtime/openapi.json")response=json(JSON.parse(readFileSync(new URL("../../gateway/openapi.json",import.meta.url),"utf8")));
      else if(request.method==="GET"&&url.pathname==="/v1/runtime/capabilities")response=json({profile:"standalone",apiVersion:"1.0.0",features:["governed-execution","delegations","named-and-role-approvals","signed-grants","independent-verification","mcp"],storage:"single-instance-sqlite",openapi:"/v1/runtime/openapi.json"});
      else response=await gateway(request) || await worker.fetch(request,env,ctx);
    } catch(error){ if(!(error instanceof ApiError)) console.error("Runtime request failed",requestId); response=problem(error instanceof ApiError?error:{status:500},requestId,req.url);}
    const headers=Object.fromEntries(response.headers);
    res.writeHead(response.status,{...headers,"x-content-type-options":"nosniff","cache-control":"no-store"});
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,host,resolve);});
  return {server,sqlite,db,signer,baseUrl:"http://"+(host.includes(":")?"["+host+"]":host)+":"+server.address().port,async close(){await new Promise(resolve=>server.close(resolve));await Promise.allSettled([...pending]);sqlite.close();}};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  process.umask(0o077);
  const runtime=await startRuntime();
  console.log("IGL standalone listening",runtime.baseUrl);
  let stopping=false;
  for(const signal of ["SIGINT","SIGTERM"])process.on(signal,async()=>{if(stopping)return;stopping=true;await runtime.close();process.exit(0);});
}
