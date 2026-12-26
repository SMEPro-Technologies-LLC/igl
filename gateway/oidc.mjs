// Standalone OAuth access-token trust. Issuers and keys are operator-pinned;
// no discovery, embedded keys, caller URLs, or identity claims set local authority.
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const scopeSet=new Set(["igl.read","igl.write","igl.execute","igl.admin"]);
const string=v=>typeof v==="string"&&v.length>0&&v.length<=512;
const object=v=>v&&typeof v==="object"&&!Array.isArray(v);
const https=v=>{try{const u=new URL(v);return u.protocol==="https:"&&!u.username&&!u.password&&!u.hash&&!u.search;}catch{return false;}};
const decode=v=>JSON.parse(Buffer.from(v,"base64url").toString("utf8"));
function keyFor(jwk){
  if(!object(jwk)||!string(jwk.kid)||!["RS256","ES256","EdDSA"].includes(jwk.alg)||Object.hasOwn(jwk,"d")||(jwk.use&&jwk.use!=="sig")||(jwk.key_ops&&!jwk.key_ops.includes("verify")))throw new Error("Invalid issuer public key");
  if((jwk.alg==="RS256"&&jwk.kty!=="RSA")||(jwk.alg==="ES256"&&(jwk.kty!=="EC"||jwk.crv!=="P-256"))||(jwk.alg==="EdDSA"&&(jwk.kty!=="OKP"||jwk.crv!=="Ed25519")))throw new Error("Issuer key algorithm mismatch");
  const key=createPublicKey({key:jwk,format:"jwk"});
  if(jwk.alg==="RS256"&&key.asymmetricKeyDetails.modulusLength<2048)throw new Error("RSA key too short");
  return {alg:jwk.alg,key};
}
export function loadOidc(path){
  if(!path)return null;
  const config=JSON.parse(readFileSync(path,"utf8")), issuers=new Map();
  if(!Array.isArray(config.issuers)||!config.issuers.length)throw new Error("At least one trusted issuer is required");
  for(const entry of config.issuers){
    const {issuer,audience,keys,bindings,clientClaim="client_id",scopeClaim="scope",tokenType="at+jwt",maxLifetimeSeconds=900}=entry;
    if(!https(issuer)||!string(audience)||!Array.isArray(keys)||!keys.length||!Array.isArray(bindings)||!bindings.length||issuers.has(issuer)||!["client_id","azp","appid"].includes(clientClaim)||!["scope","scp","roles"].includes(scopeClaim)||!["at+jwt","JWT"].includes(tokenType)||!Number.isSafeInteger(maxLifetimeSeconds)||maxLifetimeSeconds<1||maxLifetimeSeconds>3600)throw new Error("Invalid trusted issuer configuration");
    const publicKeys=new Map();
    for(const jwk of keys){if(publicKeys.has(jwk.kid))throw new Error("Duplicate issuer key");publicKeys.set(jwk.kid,keyFor(jwk));}
    const subjects=new Map();
    for(const b of bindings){
      if(![b.subject,b.clientId,b.tenantId,b.keyId,b.identityId].every(string)||!["person","workload"].includes(b.kind)||!Array.isArray(b.scopes)||!b.scopes.length||b.scopes.some(s=>!scopeSet.has(s)))throw new Error("Invalid issuer identity binding");
      const id=JSON.stringify([b.subject,b.clientId]);if(subjects.has(id))throw new Error("Duplicate issuer identity binding");subjects.set(id,b);
    }
    issuers.set(issuer,{audience,publicKeys,subjects,clientClaim,scopeClaim,tokenType,maxLifetimeSeconds});
  }
  return {
    async verify(token,now=Math.floor(Date.now()/1000)){
      try{
        if(typeof token!=="string"||token.length>16_384)return null;
        const parts=token.split(".");
        if(parts.length!==3||parts.some(x=>!x||!/^[A-Za-z0-9_-]+$/.test(x)))return null;
        const [h,c,s]=parts,header=decode(h),claim=decode(c);
        if(!object(header)||!object(claim)||!string(claim.iss)||!string(header.kid)||header.crit||header.jwk||header.jku||header.x5u||header.x5c)return null;
        const config=issuers.get(claim.iss);if(!config||header.typ!==config.tokenType)return null;
        const key=config.publicKeys.get(header.kid);if(!key||header.alg!==key.alg)return null;
        const audience=Array.isArray(claim.aud)?claim.aud:[claim.aud];
        if(audience.length!==1||audience[0]!==config.audience||!string(claim.sub)||!string(claim[config.clientClaim]))return null;
        if(!Number.isSafeInteger(claim.iat)||!Number.isSafeInteger(claim.exp)||claim.iat>now||claim.exp<=now||claim.exp<=claim.iat||claim.exp-claim.iat>config.maxLifetimeSeconds||(claim.nbf!==undefined&&(!Number.isSafeInteger(claim.nbf)||claim.nbf>now)))return null;
        const sig=Buffer.from(s,"base64url"), signed=Buffer.from(h+"."+c);
        const algorithm=key.alg==="EdDSA"?null:"sha256";
        if(!verify(algorithm,signed,key.alg==="ES256"?{key:key.key,dsaEncoding:"ieee-p1363"}:key.key,sig))return null;
        const b=config.subjects.get(JSON.stringify([claim.sub,claim[config.clientClaim]]));if(!b)return null;
        const supplied=claim[config.scopeClaim];
        const scopes=config.scopeClaim==="roles"?supplied:typeof supplied==="string"?supplied.split(/\s+/):null;
        if(!Array.isArray(scopes)||!scopes.every(string))return null;
        const scope=b.scopes.filter(x=>scopes.includes(x)).join(" ");if(!scope)return null;
        // Local key record is an authorization binding, not the provider's secret.
        return {sub:b.keyId,tid:b.tenantId,identity:b.identityId,scope,exp:claim.exp,externalKind:b.kind,issuer:claim.iss};
      }catch{return null;}
    }
  };
}
