import { DatabaseSync, backup } from "node:sqlite";
import { mkdirSync, openSync, closeSync, chmodSync, existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";


export function acquireWriter(path){
  if(path===":memory:")return ()=>{};
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  // Hold an OS-backed SQLite write lock on a separate file for the entire
  // process lifetime. The lock is released by SQLite/OS after crash or exit.
  const lock=new DatabaseSync(resolve(path)+".writer-lock");
  try{lock.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");}
  catch{lock.close();throw new Error("IGL database already has an active writer; refusing a second runtime");}
  return ()=>{lock.exec("ROLLBACK");lock.close();};
}
export async function registerSigner(db,transaction,signer,{rotate=false}={}){
  const now=new Date().toISOString();
  await transaction(async()=>{
    const existing=await db.prepare("SELECT * FROM runtime_signing_keys WHERE signer_id=?").bind(signer.id).first();
    const active=await db.prepare("SELECT * FROM runtime_signing_keys WHERE retired_at IS NULL").first();
    if(existing){
      if(existing.public_key!==signer.pub()||existing.retired_at)throw new Error("Signer ID reused or retired; provision a new unique key ID");
      return;
    }
    if(active&&!rotate)throw new Error("Signer change requires explicit rotation authorization");
    if(active)await db.prepare("UPDATE runtime_signing_keys SET retired_at=? WHERE signer_id=?").bind(now,active.signer_id).run();
    await db.prepare("INSERT INTO runtime_signing_keys VALUES (?,?,?,NULL)").bind(signer.id,signer.pub(),now).run();
  });
}
export async function trustKeys(db){
  return (await db.prepare("SELECT signer_id AS signerId,public_key AS publicKey,activated_at AS activatedAt,retired_at AS retiredAt FROM runtime_signing_keys ORDER BY activated_at,signer_id").all()).results;
}
export async function readiness(db,signer){
  try{
    if(db.dialect==="postgres"&&(await db.prepare("SELECT pg_is_in_recovery() AS standby").first()).standby)return false;
    const r=await db.prepare("SELECT signer_id FROM runtime_signing_keys WHERE retired_at IS NULL").first();
    return r?.signer_id===signer.id;
  }catch{return false;}
}
async function fileHash(path){
  const h=createHash("sha256");for await(const c of createReadStream(path))h.update(c);return h.digest("hex");
}
function integrity(path){
  const db=new DatabaseSync(path,{readOnly:true});
  try{if(db.prepare("PRAGMA quick_check").all().some(r=>Object.values(r)[0]!=="ok"))throw new Error("SQLite integrity check failed");
    if(!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_executions'").get())throw new Error("Not a runtime database");
  }finally{db.close();}
}
export async function snapshot(source,target){
  if(!existsSync(source)||existsSync(target)||existsSync(target+".sha256"))throw new Error("Source must exist and target must be new");
  const temporary=target+"."+randomUUID()+".tmp";
  closeSync(openSync(temporary,"wx",0o600));
  const db=new DatabaseSync(source,{readOnly:true});
  try{
    await backup(db,temporary);chmodSync(temporary,0o600);integrity(temporary);
    const sum=await fileHash(temporary);
    // exclusive creation prevents accidental overwrite; rename only to a new
    // target in a protected directory under operator control.
    closeSync(openSync(target,"wx",0o600));renameSync(temporary,target);
    const f=openSync(target+".sha256","wx",0o600);try{(await import("node:fs")).writeFileSync(f,sum+"\n");}finally{closeSync(f);}
    return sum;
  }finally{db.close();if(existsSync(temporary))unlinkSync(temporary);}
}
export async function restore(source,target){
  if(!existsSync(source)||existsSync(target)||existsSync(target+"-wal")||existsSync(target+"-shm"))throw new Error("Restore only into a new database location");
  if(readFileSync(source+".sha256","utf8").trim()!==await fileHash(source))throw new Error("Backup digest mismatch");
  integrity(source);
  // Reuse SQLite's consistent-copy API; the source checksum is verified, not
  // an authenticity proof. Protect snapshots and manifests independently.
  return snapshot(source,target);
}
