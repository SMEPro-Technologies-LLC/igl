// Independently deployed synthetic WellReporter destination; never a regulator.
import {readFileSync,mkdirSync} from "node:fs";
import {dirname} from "node:path";
import {startWellReporterSandbox} from "../../gateway/wellreporter-sandbox.mjs";
const env=process.env;
if(env.IGL_WELLREPORTER_SYNTHETIC_ONLY!=="1")throw new Error("Explicit synthetic-only staging confirmation required");
const required=name=>{if(!env[name])throw new Error("Missing "+name);return env[name];};
const read=name=>readFileSync(required(name),"utf8").trim();
const dbPath=required("WELLREPORTER_DATABASE");
mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
const writeToken=read("WELLREPORTER_WRITE_TOKEN_FILE"),readToken=read("WELLREPORTER_READ_TOKEN_FILE");
if(writeToken.length<32||readToken.length<32)throw new Error("Staging secrets require at least 32 characters");
const config=JSON.parse(read("WELLREPORTER_FIXTURE_FILE"));
const destination=await startWellReporterSandbox({
  dbPath,tenantId:config.tenantId,connectorId:config.connectorId,signerId:config.signerId,
  publicKey:config.publicKey,reports:config.reports,writeToken,readToken,
  host:env.HOST||"127.0.0.1",port:Number(env.PORT||8840),
  tls:{cert:readFileSync(required("WELLREPORTER_TLS_CERT_FILE")),key:readFileSync(required("WELLREPORTER_TLS_KEY_FILE"))}
});
console.log("Synthetic WellReporter staging listening",destination.baseUrl);
let stopping=false;
for(const signal of ["SIGINT","SIGTERM"])process.on(signal,async()=>{if(stopping)return;stopping=true;await destination.close();process.exit(0);});
