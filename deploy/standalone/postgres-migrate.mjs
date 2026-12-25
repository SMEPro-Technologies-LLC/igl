// Run once with the database owner's migration credential, separately from
// runtime replicas. Never give agents or serving replicas the migration secret.
import {openPostgres} from "./postgres.mjs";
const store=await openPostgres({...process.env,IGL_POSTGRES_MIGRATE:"1"});
try{console.log("IGL PostgreSQL schema ready");}finally{await store.close();}
