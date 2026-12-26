// PostgreSQL persistence for the existing platform D1 and gateway contracts.
// Shared primary/writer endpoint; no agent or destination credentials are stored here.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import pg from "pg";
const {Pool,types}=pg;
const VERSION=4;
const integer=value=>{const parsed=Number(value);if(!Number.isSafeInteger(parsed))throw new Error("Database integer outside supported range");return parsed;};
const pgTypes={getTypeParser:(oid,format)=>oid===20&&format!=="binary"?integer:types.getTypeParser(oid,format)};

// Translate only repository-authored SQL and parameter placeholders; values
// remain bound separately, never interpolated into statements.
export function postgresSql(sql){
  let query=sql.replace(/json_each\(json_extract\(decision_json,'\$\.approvers'\)\)/g,"jsonb_array_elements_text(decision_json::jsonb -> 'approvers') AS j(value)")
    .replace(/json_extract\(resource,'\$\.id'\)/g,"(resource::jsonb ->> 'id')")
    .replace(/\bAS\s+([A-Za-z_][A-Za-z_0-9]*)/gi,(match,alias)=>/[A-Z]/.test(alias)&&/[a-z]/.test(alias)?'AS "'+alias+'"':match);
  const ignore=/^\s*INSERT OR IGNORE\b/i.test(query);
  if(ignore)query=query.replace(/INSERT OR IGNORE/i,"INSERT").replace(/;\s*$/,"")+" ON CONFLICT DO NOTHING";
  let count=0;
  return query.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\?(\d+)?/g,(match,n)=>match[0]!=="?"?match:"$"+(n??++count));
}
function schemaText(paths=["../../platform/api/schema.sql","../../gateway/schema.sql","../../gateway/commercial.sql"]){
  const sources=paths.map(p=>readFileSync(new URL(p,import.meta.url),"utf8"));
  const immutable=new Set();
  const sql=sources.join("\n").replace(/\bINTEGER\b/g,"BIGINT").replace(/\bREAL\b/g,"DOUBLE PRECISION")
    .replace(/CREATE TRIGGER IF NOT EXISTS (\w+) BEFORE (UPDATE|DELETE) ON (\w+)\s+BEGIN SELECT RAISE\(ABORT,\s*'([^']*)'\); END;/g,(_,name,event,table,message)=>{
      immutable.add(table);
      return `DROP TRIGGER IF EXISTS ${name} ON ${table}; CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION igl_forbid_mutation('${message}');`;
    });
  if(/RAISE\(ABORT|CREATE TRIGGER IF NOT EXISTS/i.test(sql))throw new Error("Unsupported SQLite trigger in shared schema");
  return `CREATE OR REPLACE FUNCTION igl_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '%', TG_ARGV[0] USING ERRCODE='55000'; END; $$;\n`+sql+
    [...immutable].map(table=>`DROP TRIGGER IF EXISTS ${table}_no_truncate ON ${table}; CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION igl_forbid_mutation('append-only table');`).join("\n");
}
export async function openPostgres(config,{test=false}={}){
  const source=config.IGL_POSTGRES_URL_FILE?readFileSync(config.IGL_POSTGRES_URL_FILE,"utf8").trim():config.IGL_POSTGRES_URL;
  if(!source||config.IGL_POSTGRES_URL_FILE&&config.IGL_POSTGRES_URL)throw new Error("Configure one PostgreSQL URL secret source");
  const url=new URL(source);
  if(!["postgresql:","postgres:"].includes(url.protocol)||!url.hostname||!url.pathname.slice(1)||url.search||url.hash)throw new Error("PostgreSQL URL must name a database and must not contain SSL query overrides");
  const ca=config.IGL_POSTGRES_CA_FILE?readFileSync(config.IGL_POSTGRES_CA_FILE,"utf8"):undefined;
  const insecure=(test||config.IGL_ENV==="sandbox"&&config.IGL_POSTGRES_INSECURE_LOCAL==="1")&&["127.0.0.1","localhost"].includes(url.hostname);
  const pool=new Pool({connectionString:source,ssl:insecure?false:{rejectUnauthorized:true,...(ca?{ca}:{})},max:Math.min(32,Math.max(2,Number(config.IGL_POSTGRES_POOL_SIZE)||10)),connectionTimeoutMillis:5000,idleTimeoutMillis:10000,maxLifetimeSeconds:60,statement_timeout:20000,lock_timeout:15000,idle_in_transaction_session_timeout:15000,types:pgTypes,application_name:"igl-runtime"});
  pool.on("error",()=>console.error("IGL PostgreSQL idle connection lost"));
  const scope=new AsyncLocalStorage();
  const query=(sql,args=[])=>{
    const ctx=scope.getStore();
    // Never silently fall back to a new connection if a request lost its lock.
    if(ctx?.released||ctx?.failed)throw new Error("Database request lock was lost");
    return (ctx?.client??pool).query(postgresSql(sql),args.map(v=>v??null)).catch(err=>{if(ctx&&(err.code?.startsWith("08")||!err.code||["57P01","57P02","57P03"].includes(err.code)))ctx.failed=true;throw err;});
  };
  async function session(fn){
    if(scope.getStore())return fn();
    const client=await pool.connect();
    const ctx={client,released:false,failed:false,tx:false};
    const onError=()=>{ctx.failed=true;};
    client.on("error",onError);
    try{return await scope.run(ctx,fn);}
    finally{ctx.released=true;client.removeListener("error",onError);client.release(ctx.failed);}
  }
  async function transaction(fn){
    return session(async()=>{
      const ctx=scope.getStore();
      if(ctx.tx)return fn();
      await query("BEGIN");ctx.tx=true;
      try{const out=await fn();await query("COMMIT");return out;}
      catch(err){try{await query("ROLLBACK");}catch{ctx.failed=true;}throw err;}
      finally{ctx.tx=false;}
    });
  }
  // Request lock spans only a tenant's operations and is session-scoped, not
  // a database transaction. Admission writes commit before network effects.
  async function requestLock(key,fn){
    return session(async()=>{
      const ctx=scope.getStore();
      await query("SELECT pg_advisory_lock(hashtextextended(?, 795030))",[key]);
      try{return await fn();}
      finally{
        try{const r=await query("SELECT pg_advisory_unlock(hashtextextended(?, 795030)) AS unlocked",[key]);if(!r.rows[0]?.unlocked)ctx.failed=true;}
        catch{ctx.failed=true;}
      }
    });
  }
  const db={
    dialect:"postgres",
    prepare(sql){
      const make=(args=[])=>({
        bind:(...values)=>make(values),
        async first(column){const row=(await query(sql,args)).rows[0];return row?column?row[column]:row:null;},
        async all(){return {success:true,results:(await query(sql,args)).rows};},
        async run(){const result=await query(sql,args);return {success:true,meta:{changes:result.rowCount??0}};},
        async execute(){const result=await query(sql,args);return {success:true,results:result.rows,meta:{changes:result.rowCount??0}};}
      });
      return make();
    },
    async batch(statements){return transaction(async()=>{const out=[];for(const s of statements)out.push(await s.execute());return out;});}
  };
  try{
    // Only the migration role should be allowed to initialize schema in production.
    if(config.IGL_POSTGRES_MIGRATE==="1"){
      await transaction(async()=>{
        await query("SELECT pg_advisory_xact_lock(795031)");
        await query("CREATE TABLE IF NOT EXISTS runtime_storage_schema (version BIGINT PRIMARY KEY)");
        const installed=await query("SELECT max(version) AS version FROM runtime_storage_schema");
        if(installed.rows[0].version===null){await query(schemaText());await query("INSERT INTO runtime_storage_schema VALUES (?)",[VERSION]);}
        else if([1,2,3].includes(installed.rows[0].version)){await query(schemaText(["../../gateway/commercial.sql"]));await query("INSERT INTO runtime_storage_schema VALUES (?)",[VERSION]);}
        else if(installed.rows[0].version!==VERSION)throw new Error("Unsupported runtime PostgreSQL schema version");
      });
    }
    const result=await query("SELECT max(version) AS version FROM runtime_storage_schema");
    if(result.rows[0].version!==VERSION)throw new Error("Run the reviewed PostgreSQL migration first");
    const writer=await query("SELECT pg_is_in_recovery() AS standby");
    if(writer.rows[0].standby)throw new Error("IGL requires the fenced writable PostgreSQL primary endpoint");
  }catch(err){await pool.end();throw err;}
  return {db,transaction,requestLock,async close(){await pool.end();}};
}
