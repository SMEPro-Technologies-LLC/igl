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
import { loadVaultSigner } from "./vault-signer.mjs";
import { loadOidc } from "../../gateway/oidc.mjs";
import { acquireWriter, registerSigner, trustKeys, readiness } from "./operations.mjs";
import { proofSubject } from "../../govgate/server.js";
import { createCommercial } from "../../gateway/commercial.mjs";
import { createRuntimeMcp } from "../../gateway/mcp.mjs";

export async function startRuntime({ env: config = process.env, dbPath = config.IGL_DATABASE || "./data/igl.sqlite", port = Number(config.PORT || 8801), host = config.HOST || "127.0.0.1", test = false, proof } = {}) {
  if (!["production","sandbox"].includes(config.IGL_ENV)) throw new Error("Set IGL_ENV=production or sandbox");
  const hostPrivate = host==="127.0.0.1" || host==="::1";
  if (!hostPrivate && config.IGL_BEHIND_TLS_PROXY!=="1") throw new Error("Non-loopback bind requires IGL_BEHIND_TLS_PROXY=1 and a trusted TLS reverse proxy");
  const signingPem = config.SIGNING_KEY_FILE ? readFileSync(config.SIGNING_KEY_FILE,"utf8") : config.SIGNING_KEY_PEM;
  const bootstrap = config.BOOTSTRAP_TOKEN_FILE ? readFileSync(config.BOOTSTRAP_TOKEN_FILE,"utf8").trim() : config.BOOTSTRAP_TOKEN;
  const vault=config.IGL_SIGNER_MODE==="vault";
  if(vault&&signingPem)throw new Error("Configure either Vault signing or a local signing key, never both");
  if(config.IGL_ENV==="production" && ((!signingPem&&!vault) || typeof bootstrap!=="string" || bootstrap.length<32)) throw new Error("Production requires a persistent Ed25519 signing key and bootstrap secret >=32 characters");
  const storage=config.IGL_STORAGE||"sqlite";
  if(!["sqlite","postgres"].includes(storage))throw new Error("Unsupported runtime storage");
  if(storage==="postgres"&&!test&&config.IGL_ENV==="production"&&config.IGL_POSTGRES_MIGRATE==="1")throw new Error("Run postgres-migrate.mjs with a separate migration credential");
  if(storage==="postgres"&&(!signingPem&&!vault))throw new Error("PostgreSQL replicas require a common persistent signing key");
  if(storage==="postgres"&&config.IGL_ALLOW_SIGNER_ROTATION==="1")throw new Error("Drain replicas and rotate signing keys using a controlled maintenance procedure");
  if(storage==="sqlite"&&dbPath!==":memory:")mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
  const oidc=loadOidc(config.IGL_OIDC_FILE);
  if(config.IGL_REQUIRE_OIDC==="1"&&!oidc)throw new Error("Trusted issuer configuration is required");
  const unlock=storage==="sqlite"?acquireWriter(dbPath):()=>{};
  let store;
  try {
  store=storage==="postgres"?await (await import("./postgres.mjs")).openPostgres(config,{test}):openDatabase(dbPath);
  const {sqlite,db}=store;
  const env={...config,DB:db,SIGNING_KEY_PEM:signingPem,BOOTSTRAP_TOKEN:bootstrap,RUNTIME_STANDALONE:true,RUNTIME_OIDC:oidc,RUNTIME_REQUIRE_OIDC:config.IGL_REQUIRE_OIDC==="1"};
  const signer=vault?await loadVaultSigner(config,{test}):await loadSigner(env,db);
  env.RUNTIME_SIGNER=signer;
  env.RUNTIME_LOCAL_ISSUER=config.IGL_LOCAL_ISSUER||"urn:igl:runtime:"+signer.id;
  // Provider contract remains unverified for id-me.ai; no use of that adapter in standalone protected execution.
  const proofConfig={...config,PROOFING_TOKEN:config.PROOFING_TOKEN_FILE?readFileSync(config.PROOFING_TOKEN_FILE,"utf8").trim():config.PROOFING_TOKEN};
  const connectors=loadConnectors(config.IGL_CONNECTORS_FILE,{test,env:config});
  if (!test && connectors.size) {
    if(config.PROOFING_PROVIDER!=="custom-http" || !config.PROOFING_URL || !proofConfig.PROOFING_TOKEN)throw new Error("Protected connectors require a reviewed custom-http subject-proofing provider");
    const u=new URL(config.PROOFING_URL);
    if(u.protocol!=="https:"||u.username||u.password||u.hash)throw new Error("Proofing requires a trusted HTTPS endpoint");
    if (config.IGL_ENV==="production"&&(!oidc||!env.RUNTIME_REQUIRE_OIDC))throw new Error("Production protected connectors require trusted issuer access tokens");
    if(config.IGL_ENV==="production"&&[...connectors.values()].some(c=>!c.requiresSignedInvocation))throw new Error("Production connectors must enforce destination-side signed invocation");
  }
  await store.requestLock("runtime-signers",()=>registerSigner(db,store.transaction,signer,{rotate:config.IGL_ALLOW_SIGNER_ROTATION==="1"}));
  const commercial=createCommercial({db,transaction:store.transaction,env,signer});
  const gateway=createGateway({commercial,db,transaction:store.transaction,env,signer,connectors,catalogPath:config.IGL_CATALOG_FILE,proof:proof??(who=>proofSubject(who,proofConfig))});
  const expireContext=()=>store.requestLock("runtime-cleanup",()=>db.prepare("DELETE FROM runtime_context_refs WHERE expires_at<=?").bind(Date.now()).run());
  await expireContext();
  const runtimeMcp=createRuntimeMcp(gateway,{requireOidc:env.RUNTIME_REQUIRE_OIDC});
  const server=createServer({requestTimeout:30_000,headersTimeout:10_000,maxHeaderSize:16_384},async (req,res)=>{
    const requestId=uuid(); let response;
    try {
      const parts=[]; let length=0;
      for await(const chunk of req){length+=chunk.length;if(length>1_000_000)throw new ApiError(413,"Payload too large","Body exceeds 1 MB");parts.push(chunk);}
      // Do not trust Host or proxy forwarding headers as identity or routing authority.
      const url=new URL(req.url,"http://localhost");
      if(url.origin!=="http://localhost")throw new ApiError(400,"Invalid request target","Use an origin-form request");
      const request=new Request(url,{method:req.method,headers:req.headers,body:["GET","HEAD"].includes(req.method)?undefined:Buffer.concat(parts)});
      const pending=new Set();
      const ctx={runtimeMcp,waitUntil(promise){const p=Promise.resolve(promise);pending.add(p);p.catch(()=>console.error("Background task failed")).finally(()=>pending.delete(p));}};
      // The header selects a lock, not authority; existing authentication independently validates it.
      const tenant=["/admin/bootstrap","/sandbox/signup","/oauth/token"].includes(url.pathname)?null:request.headers.get("x-igl-tenant-id");
      if(commercial.storefront && ["/v1/store","/v1/store/finix"].includes(url.pathname)){
        response=await readiness(db,signer)?await commercial.storefront(request,store.requestLock):json({status:"not_ready"},503);
      }else await store.requestLock(tenant?"tenant:"+tenant:"runtime-bootstrap",async()=>{
      try {
      const ready=await readiness(db,signer);
      if(!ready){response=json({status:"not_ready"},503);return;}
      const assets={"/runtime/admin":["admin.html","text/html; charset=utf-8"],"/runtime/admin.css":["admin.css","text/css; charset=utf-8"],"/runtime/admin-ui.mjs":["admin-ui.mjs","text/javascript; charset=utf-8"]};
      if(request.method==="GET"&&Object.hasOwn(assets,url.pathname)){
        const [file,type]=assets[url.pathname];
        response=new Response(readFileSync(new URL(file,import.meta.url)),{headers:{"content-type":type,"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'","referrer-policy":"no-referrer"}});
      }
      else if(request.method==="GET"&&url.pathname==="/v1/runtime/ready"){response=json({status:"ready"});}
      else if(request.method==="GET"&&url.pathname==="/v1/runtime/trust")response=json({keys:await trustKeys(db)});
      else if(request.method==="GET"&&url.pathname==="/v1/runtime/openapi.json")response=json(JSON.parse(readFileSync(new URL("../../gateway/openapi.json",import.meta.url),"utf8")));
      else if(request.method==="GET"&&url.pathname==="/v1/runtime/capabilities")response=json({profile:"standalone",apiVersion:"1.0.0",features:["governed-execution","delegations","named-and-role-approvals","signed-grants","independent-verification","mcp","trusted-issuers","key-history",storage==="postgres"?"shared-postgresql":"exclusive-writer","permissioned-execution-context","tenant-admin","review-queue",...(commercial.mode!=="off"?["commercial-entitlements","commercial-invoicing","deployment-licensing"]:[])],commercialMode:commercial.mode,deploymentFingerprint:commercial.fingerprint,storage:storage==="postgres"?"shared-postgresql":"single-instance-sqlite",openapi:"/v1/runtime/openapi.json"});
      else response=await commercial.handle(request) || await gateway(request) || await worker.fetch(request,env,ctx);
      } finally {while(pending.size)await Promise.allSettled([...pending]);}
      });
    } catch(error){ if(!(error instanceof ApiError)) console.error("Runtime request failed",requestId); response=problem(error instanceof ApiError?error:{status:storage==="postgres"&&(!error.code||error.code?.startsWith("08")||["ECONNREFUSED","ECONNRESET","57P01","57P02","57P03","57014","55P03"].includes(error.code))?503:500},requestId,req.url);}
    const headers=Object.fromEntries(response.headers);
    res.writeHead(response.status,{...headers,"x-content-type-options":"nosniff","cache-control":"no-store"});
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,host,resolve);});
  const cleanup=setInterval(()=>{expireContext().catch(()=>console.error("Runtime retention cleanup failed"));},60_000);cleanup.unref();
  return {server,sqlite,db,signer,baseUrl:"http://"+(host.includes(":")?"["+host+"]":host)+":"+server.address().port,async close(){clearInterval(cleanup);await new Promise(resolve=>server.close(resolve));await store.close();unlock();}};
  } catch(error){await store?.close();unlock();throw error;}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  process.umask(0o077);
  const runtime=await startRuntime();
  console.log("IGL standalone listening",runtime.baseUrl);
  let stopping=false;
  for(const signal of ["SIGINT","SIGTERM"])process.on(signal,async()=>{if(stopping)return;stopping=true;await runtime.close();process.exit(0);});
}
