// Vault Transit Ed25519 signer. The private key never reaches IGL.
// Pin the public key and exact Transit version through trusted deployment configuration.
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical } from "../../platform/api/src/lib/crypto.js";
const safeName=v=>typeof v==="string"&&/^[A-Za-z0-9_-]+$/.test(v);
export async function loadVaultSigner(config,{test=false,fetcher=fetch}={}){
  const url=new URL(config.VAULT_ADDR),mount=config.IGL_VAULT_TRANSIT_MOUNT||"transit",name=config.IGL_VAULT_KEY_NAME,version=Number(config.IGL_VAULT_KEY_VERSION);
  if((url.protocol!=="https:"&&!(test&&url.protocol==="http:"&&url.hostname==="127.0.0.1"))||url.username||url.password||url.search||url.hash||url.pathname!=="/"||!safeName(mount)||!safeName(name)||!Number.isSafeInteger(version)||version<1||!safeName(config.SIGNER_ID)||!config.IGL_VAULT_PUBLIC_KEY_FILE||!config.VAULT_TOKEN_FILE)throw new Error("Invalid Vault signer configuration");
  const pub=readFileSync(config.IGL_VAULT_PUBLIC_KEY_FILE,"utf8").trim();
  const key=createPublicKey({key:Buffer.from(pub,"base64"),format:"der",type:"spki"});
  if(key.asymmetricKeyType!=="ed25519")throw new Error("Vault key must be Ed25519");
  const endpoint=new URL("/v1/"+mount+"/sign/"+name,url);
  const verifyRaw=(data,signature)=>{try{return verify(null,data,key,signature);}catch{return false;}};
  const signer={
    id:config.SIGNER_ID,
    pub:()=>key.export({type:"spki",format:"der"}).toString("base64"),
    jwk:()=>({...key.export({format:"jwk"}),kid:config.SIGNER_ID,alg:"EdDSA",use:"sig"}),
    verifyRaw,
    async signRaw(bytes){
      const token=readFileSync(config.VAULT_TOKEN_FILE,"utf8").trim();
      if(!token)throw new Error("Vault token missing");
      const response=await fetcher(endpoint,{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),headers:{"content-type":"application/json","x-vault-token":token,...(config.VAULT_NAMESPACE?{"x-vault-namespace":config.VAULT_NAMESPACE}:{})},body:JSON.stringify({input:Buffer.from(bytes).toString("base64"),key_version:version})});
      if(!response.ok||!response.body)throw new Error("Vault signing failed");
      const reader=response.body.getReader();let size=0;const chunks=[];
      try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>16_384)throw new Error("Vault response too large");chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
      const data=JSON.parse(Buffer.concat(chunks)).data;
      const prefix="vault:v"+version+":";
      if(typeof data?.signature!=="string"||!data.signature.startsWith(prefix))throw new Error("Unexpected Vault signature version");
      const signature=Buffer.from(data.signature.slice(prefix.length),"base64");
      if(signature.length!==64||!verifyRaw(bytes,signature))throw new Error("Vault signature failed pinned-key verification");
      return signature;
    },
    async sign(domain,payload){return (await this.signRaw(Buffer.from(domain+canonical(payload),"utf8"))).toString("base64");}
  };
  // No fallback to an automatically generated local key if managed signing is unavailable.
  await signer.signRaw(Buffer.from("IGL-VAULT-STARTUP-v1:"+signer.id));
  return signer;
}
