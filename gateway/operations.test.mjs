import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync,sign } from "node:crypto";
import { startRuntime } from "../deploy/standalone/server.mjs";
import { ServiceSigner } from "../platform/api/src/lib/crypto.js";
import { snapshot,restore } from "../deploy/standalone/operations.mjs";
import { loadVaultSigner } from "../deploy/standalone/vault-signer.mjs";

test("pinned OAuth issuer and workload binding, revocation, exclusive writer, rotation and backup restore",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-operations-"));
  const dbPath=join(dir,"platform.sqlite"),env={IGL_ENV:"sandbox",RATE_BURST:"100000"};
  let rt=await startRuntime({env,dbPath,port:0,test:true});
  t.after(async()=>{if(rt)await rt.close();rmSync(dir,{recursive:true,force:true});});
  async function call(method,path,body,key,tenant,status){
    const res=await fetch(rt.baseUrl+path,{method,headers:{"content-type":"application/json",...(key?{authorization:"Bearer "+key,"x-igl-tenant-id":tenant}:{})},body:body===undefined?undefined:JSON.stringify(body)});
    const out=await res.json();assert.equal(res.status,status,JSON.stringify(out));return out;
  }
  const signup=await call("POST","/sandbox/signup",{organization:"Fixture",email:"fixture@example.invalid"},null,null,201);
  const worker=await call("POST","/v1/identities",{type:"system",displayName:"Fixture workload"},signup.apiKey,signup.tenantId,201);
  const local=await call("POST","/admin/keys",{identityId:worker.id,scopes:["igl.read","igl.execute"]},signup.apiKey,signup.tenantId,201);
  const issuer="https://issuer.example.invalid",audience="igl-fixture";
  const {publicKey,privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  const config=join(dir,"oidc.json");
  writeFileSync(config,JSON.stringify({issuers:[{issuer,audience,keys:[{...publicKey.export({format:"jwk"}),kid:"issuer-key",alg:"RS256"}],bindings:[{subject:"svc",clientId:"client",tenantId:signup.tenantId,keyId:local.clientId,identityId:worker.id,kind:"workload",scopes:["igl.read","igl.execute"]}]}]}));
  const initialKey=rt.signer.pub(),initialId=rt.signer.id;
  await assert.rejects(startRuntime({env,dbPath,port:0,test:true}),/active writer/);
  await rt.close();rt=null;
  env.IGL_OIDC_FILE=config;env.IGL_REQUIRE_OIDC="1";
  rt=await startRuntime({env,dbPath,port:0,test:true});
  const jwt=(overrides={},header={})=>{
    const now=Math.floor(Date.now()/1000);
    const parts=[{alg:"RS256",typ:"at+jwt",kid:"issuer-key",...header},{iss:issuer,aud:audience,sub:"svc",client_id:"client",scope:"igl.read igl.execute igl.admin",iat:now,exp:now+300,...overrides}].map(v=>Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
    return parts+"."+sign("sha256",Buffer.from(parts),privateKey).toString("base64url");
  };
  await call("GET","/v1/identities/me?purpose=identity-introduction",undefined,jwt(),signup.tenantId,200);
  await call("GET","/v1/runtime/admin",undefined,jwt(),signup.tenantId,403);
  await call("GET","/v1/identities/me?purpose=identity-introduction",undefined,jwt(),"cross-tenant",403);
  for(const token of [jwt({aud:"other"}),jwt({iss:"https://other.invalid"}),jwt({sub:"unbound"}),jwt({client_id:"other"}),jwt({exp:1}),jwt({nbf:Date.now()}),jwt({scope:"igl.admin"}),jwt({}, {alg:"none"}),jwt({}, {typ:"JWT"}),jwt({}, {jku:"https://host.invalid"})]){
    await call("GET","/v1/identities/me?purpose=identity-introduction",undefined,token,signup.tenantId,401);
  }
  await call("GET","/v1/executions/unknown",undefined,local.apiKey,signup.tenantId,401);
  await call("GET","/v1/executions/unknown",undefined,jwt(),signup.tenantId,404);
  const good=jwt();await call("POST","/admin/keys/revoke",{clientId:local.clientId},signup.apiKey,signup.tenantId,200);
  await call("GET","/v1/identities/me?purpose=identity-introduction",undefined,good,signup.tenantId,401);
  const backupPath=join(dir,"backup.sqlite");
  await snapshot(dbPath,backupPath);
  await rt.close();rt=null;
  const restored=join(dir,"restored.sqlite");await restore(backupPath,restored);
  rt=await startRuntime({env,dbPath:restored,port:0,test:true});
  assert.equal(rt.signer.pub(),initialKey);
  await call("GET","/v1/identities/me?purpose=identity-introduction",undefined,signup.apiKey,signup.tenantId,200);
  await rt.close();rt=null;
  const signer=ServiceSigner.generate("rotated");
  const rotated={...env,SIGNER_ID:signer.id,SIGNING_KEY_PEM:signer.toPem()};
  await assert.rejects(startRuntime({env:rotated,dbPath,port:0,test:true}),/rotation authorization/);
  rt=await startRuntime({env:{...rotated,IGL_ALLOW_SIGNER_ROTATION:"1"},dbPath,port:0,test:true});
  const history=await call("GET","/v1/runtime/trust",undefined,null,null,200);
  assert.equal(history.keys.length,2);assert.equal(history.keys.find(k=>k.signerId===initialId).publicKey,initialKey);
  assert.ok(history.keys.find(k=>k.signerId===initialId).retiredAt);
  await rt.close();rt=null;
  await assert.rejects(startRuntime({env,dbPath,port:0,test:true}),/retired/);
  writeFileSync(backupPath+".sha256","invalid");
  await assert.rejects(restore(backupPath,join(dir,"bad.sqlite")),/digest mismatch/);
});

test("Vault Transit contract pins version and public key; no fallback on bad signature",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"igl-vault-"));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=ServiceSigner.generate("fixture"),publicPath=join(dir,"public"),tokenPath=join(dir,"token");
  writeFileSync(publicPath,key.pub());writeFileSync(tokenPath,"fixture-secret");
  const config={VAULT_ADDR:"https://vault.example.invalid",IGL_VAULT_KEY_NAME:"fixture",IGL_VAULT_KEY_VERSION:"2",SIGNER_ID:"fixture-v2",IGL_VAULT_PUBLIC_KEY_FILE:publicPath,VAULT_TOKEN_FILE:tokenPath};
  let invalid=false,requests=0;
  const fetcher=async(url,opts)=>{
    requests++;assert.equal(url.pathname,"/v1/transit/sign/fixture");assert.equal(opts.headers["x-vault-token"],"fixture-secret");
    const body=JSON.parse(opts.body);assert.equal(body.key_version,2);
    return Response.json({data:{signature:(invalid?"vault:v3:":"vault:v2:")+key.signRaw(Buffer.from(body.input,"base64")).toString("base64")}});
  };
  const signer=await loadVaultSigner(config,{fetcher});
  const signature=await signer.sign("fixture:",{value:42});
  assert.equal(ServiceSigner.verify("fixture:",{value:42},key.pub(),signature),true);assert.equal(requests,2);
  invalid=true;await assert.rejects(signer.sign("fixture:",{}),/signature version/);
  await assert.rejects(loadVaultSigner(config,{fetcher}),/signature version/);
});
