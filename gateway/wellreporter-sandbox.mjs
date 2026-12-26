// Synthetic destination contract only. This service cannot submit real filings.
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { canonical, safeEqual, sha256 } from "../platform/api/src/lib/crypto.js";
import { verifyInvocation } from "./invocation.mjs";

export async function startWellReporterSandbox({dbPath, tenantId, connectorId, signerId, publicKey, writeToken, readToken, reports, port=0, host="127.0.0.1", tls=null}) {
  if (![dbPath,tenantId,connectorId,signerId,publicKey,writeToken,readToken].every(x=>typeof x==="string"&&x.length>0) || writeToken===readToken || !Array.isArray(reports)) throw new Error("Invalid sandbox configuration");
  if(!["127.0.0.1","::1"].includes(host)&&!tls)throw new Error("Non-loopback staging requires TLS");
  const catalog=new Map();
  for(const report of reports) {
    const {id,version,operatorId,period,leaseId,sourceLeaseIds}=report;
    if (![id,version,operatorId,period,leaseId].every(x=>typeof x==="string"&&x.length>0) || !Array.isArray(sourceLeaseIds)||!sourceLeaseIds.length||!sourceLeaseIds.every(x=>typeof x==="string"&&x.length>0)) throw new Error("Invalid synthetic report");
    const key=canonical([id,version]);
    if(catalog.has(key))throw new Error("Duplicate synthetic report version");
    catalog.set(key,structuredClone(report));
  }
  const db=new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sandbox_report_versions(tenant_id TEXT NOT NULL, report_id TEXT NOT NULL, version TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY(tenant_id,report_id,version));
    CREATE TABLE IF NOT EXISTS sandbox_submissions(
      tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, report_id TEXT NOT NULL, version TEXT NOT NULL,
      request_hash TEXT NOT NULL, resource_json TEXT NOT NULL, evidence_ref TEXT NOT NULL, authorization_json TEXT NOT NULL,
      PRIMARY KEY(tenant_id,execution_id), UNIQUE(tenant_id,report_id,version)
    );`);
  // A previously configured version can never silently change content.
  try {
    db.exec("BEGIN IMMEDIATE");
    const prior=db.prepare("SELECT content_hash FROM sandbox_report_versions WHERE tenant_id=? AND report_id=? AND version=?");
    const add=db.prepare("INSERT INTO sandbox_report_versions VALUES (?,?,?,?)");
    for(const report of catalog.values()){
      const contentHash=sha256(canonical(report));
      const old=prior.get(tenantId,report.id,report.version);
      if(old&&old.content_hash!==contentHash)throw new Error("Synthetic report version content changed");
      if(!old)add.run(tenantId,report.id,report.version,contentHash);
    }
    db.exec("COMMIT");
  } catch(err){db.exec("ROLLBACK");db.close();throw err;}
  const select=db.prepare("SELECT * FROM sandbox_submissions WHERE tenant_id=? AND execution_id=?");
  const insert=db.prepare("INSERT INTO sandbox_submissions VALUES (?,?,?,?,?,?,?,?)");
  const config={tenantId,connectorId,signerId,publicKey,action:"production_report.submit"};
  const handler=async(req,res)=>{
    function reply(status,body) {res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(body));}
    try {
      const url=new URL(req.url,"http://127.0.0.1");
      if(req.method==="GET"&&url.pathname==="/verify") {
        if(!safeEqual(req.headers.authorization,"Bearer "+readToken))return reply(401,{error:"unauthorized"});
        const row=select.get(tenantId,url.searchParams.get("executionId")??"");
        return reply(200,row?{status:"applied",executionId:row.execution_id,tenantId:row.tenant_id,requestHash:row.request_hash,resource:JSON.parse(row.resource_json),evidenceRef:row.evidence_ref}:{status:"unknown"});
      }
      if(req.method!=="POST"||url.pathname!=="/submit")return reply(404,{error:"not_found"});
      if(!safeEqual(req.headers.authorization,"Bearer "+writeToken))return reply(401,{error:"unauthorized"});
      let bytes=0;const chunks=[];
      for await(const part of req) { bytes+=part.length;if(bytes>65_536)return reply(413,{error:"request_too_large"});chunks.push(part); }
      let e;try{e=JSON.parse(Buffer.concat(chunks));}catch{return reply(400,{error:"invalid_json"});}
      if(!verifyInvocation(e,config)||req.headers["idempotency-key"]!==e.executionId)return reply(403,{error:"invalid_invocation"});
      const op=e.operation,r=op.resource,p=op.parameters;
      if(!r||r.type!=="production_report"||!p||Object.keys(p).sort().join(",")!=="operatorId,period")return reply(422,{error:"invalid_operation"});
      const fixture=catalog.get(canonical([r.id,r.version]));
      if(!fixture||fixture.operatorId!==p.operatorId||fixture.period!==p.period)return reply(409,{error:"report_precondition_failed"});
      if(!fixture.sourceLeaseIds.every(lease=>lease===fixture.leaseId))return reply(409,{error:"source_lease_mismatch"});
      // No await between preconditions and durable insert. SQLite enforces both uniqueness constraints.
      const old=select.get(tenantId,e.executionId);
      if(old)return old.request_hash===e.requestHash?reply(200,{executionId:e.executionId,accepted:true}):reply(409,{error:"idempotency_conflict"});
      try { insert.run(tenantId,e.executionId,r.id,r.version,e.requestHash,canonical(r),"sandbox:"+randomUUID(),canonical(e.authorization)); }
      catch(err) { if(String(err.message).includes("UNIQUE constraint failed"))return reply(409,{error:"report_already_submitted"});throw err; }
      return reply(200,{executionId:e.executionId,accepted:true});
    } catch { if(!res.headersSent)reply(500,{error:"sandbox_error"});else res.destroy(); }
  };
  const server=tls?createTlsServer({...tls,minVersion:"TLSv1.2"},handler):createServer(handler);
  server.requestTimeout=30_000;server.headersTimeout=10_000;
  try{await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,host,resolve);});}
  catch(err){db.close();throw err;}
  return {baseUrl:(tls?"https":"http")+"://"+(host.includes(":")?"["+host+"]":host)+":"+server.address().port,close:async()=>{await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));db.close();}};
}
