import assert from "node:assert/strict";
import { writeFileSync,readFileSync } from "node:fs";
const {IGL_SMOKE_ORIGIN:base,IGL_SMOKE_BOOTSTRAP:bootstrap,IGL_SMOKE_STATE:state}=process.env;
if(process.env.CI!=="true"||base!=="http://127.0.0.1:18801")throw new Error("Isolated CI smoke only");
async function call(method,path,status,body,headers={}){
  const res=await fetch(base+path,{method,headers:{"content-type":"application/json",...headers},body:body===undefined?undefined:JSON.stringify(body)});
  assert.equal(res.status,status,method+" "+path);
  return res.json();
}
const trust=await call("GET","/v1/runtime/trust",200);
assert.equal(trust.keys.length,1);
if(process.argv[2]==="initial"){
  await call("POST","/admin/bootstrap",403,{},{"x-igl-bootstrap":"invalid"});
  const root=await call("POST","/admin/bootstrap",201,{name:"CI fixture"},{"x-igl-bootstrap":bootstrap});
  const tenant=await call("POST","/admin/tenants",201,{name:"CI synthetic tenant"},{authorization:"Bearer "+root.apiKey,"x-igl-tenant-id":root.tenantId});
  const headers={authorization:"Bearer "+tenant.apiKey,"x-igl-tenant-id":tenant.tenantId};
  const identity=await call("POST","/v1/identities",201,{type:"person",displayName:"CI fixture"},headers);
  const admin=await call("GET","/v1/runtime/admin",200,undefined,headers);assert.deepEqual(admin.connectors,[]);
  assert.equal((await fetch(base+"/runtime/admin")).status,200);
  await call("GET","/v1/runtime/admin",401);
  await call("GET","/v1/runtime/admin",403,undefined,{...headers,"x-igl-tenant-id":root.tenantId});
  writeFileSync(state,JSON.stringify({root,tenant,identity,key:trust.keys[0].publicKey}),{mode:0o600});
}else if(process.argv[2]==="restarted"){
  const saved=JSON.parse(readFileSync(state,"utf8"));assert.equal(trust.keys[0].publicKey,saved.key);
  const got=await call("GET","/v1/identities/"+saved.identity.id,200,undefined,{authorization:"Bearer "+saved.tenant.apiKey,"x-igl-tenant-id":saved.tenant.tenantId});
  assert.equal(got.id,saved.identity.id);
  await call("POST","/admin/bootstrap",409,{},{"x-igl-bootstrap":bootstrap});
}else if(process.argv[2]==="commercial"){
  const saved=JSON.parse(readFileSync(state,"utf8"));
  assert.equal(trust.keys[0].publicKey,saved.key);
  assert.equal((await call("GET","/v1/runtime/capabilities",200)).commercialMode,"managed");
  const platform={authorization:"Bearer "+saved.root.apiKey,"x-igl-tenant-id":saved.root.tenantId};
  const customer={...platform,"x-igl-tenant-id":saved.tenant.tenantId};
  await call("POST","/admin/tenants",403,{name:"bypass"},platform);
  const adoption=await call("POST","/v1/commercial/adopt",201,{customerRef:"ci-existing-commercial",planId:"business"},customer);
  assert.equal(adoption.billing.amountMinor,49900);
  const customerAdmin={authorization:"Bearer "+saved.tenant.apiKey,"x-igl-tenant-id":saved.tenant.tenantId};
  assert.equal((await call("GET","/v1/commercial/account",200,undefined,customerAdmin)).effective,null);
  await call("POST","/v1/commercial/invoices/"+adoption.billing.invoiceId+"/settle",200,{eventRef:"ci-payment-fixture",amountMinor:49900,currency:"USD"},customer);
  assert.equal((await call("GET","/v1/commercial/account",200,undefined,customerAdmin)).effective.planId,"business");
  const created=await call("POST","/v1/commercial/provision",201,{name:"New CI customer",customerRef:"ci-new-commercial",planId:"developer"},{...platform,"idempotency-key":"ci-new-commercial"});
  assert.equal(created.billing.status,"open");
  assert.equal((await call("GET","/v1/commercial/account",200,undefined,{authorization:"Bearer "+created.apiKey,"x-igl-tenant-id":created.tenantId})).effective,null);
  console.log("Commercial managed Compose upgrade, activation and new tenant passed.");
}else throw new Error("Invalid smoke phase");
