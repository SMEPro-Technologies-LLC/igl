// D1-compatible subset used by platform/api. One SQLite database per runtime.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export function openDatabase(path) {
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000");
  sqlite.exec(readFileSync(new URL("../../platform/api/schema.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../../gateway/schema.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../../gateway/commercial.sql", import.meta.url), "utf8"));
  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const make = (args = []) => {
        // The hosted API uses both numbered and anonymous SQLite parameters.
        const values = /\?\d+/.test(sql) ? [Object.fromEntries(args.map((v,i) => ["?" + (i+1), v ?? null]))] : args.map(v => v ?? null);
        return {
          bind: (...values) => make(values),
          first: async (column) => { const row = stmt.get(...values); return row ? (column ? row[column] : row) : null; },
          all: async () => ({ success: true, results: stmt.all(...values) }),
          run: async () => { const info = stmt.run(...values); return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } }; },
          executeSync: () => { if (stmt.columns().length) return { success:true, results:stmt.all(...values) }; const info=stmt.run(...values); return {success:true,meta:{changes:Number(info.changes)}}; }
        };
      };
      return make();
    },
    async batch(statements) { const execute=()=>statements.map(s => s.executeSync()); return sqlite.isTransaction ? execute() : transaction(sqlite,execute); }
  };
  let tail=Promise.resolve();
  const requestLock=(_key,fn)=>{const result=tail.then(fn);tail=result.catch(()=>{});return result;};
  const asyncTransaction=async fn=>{
    sqlite.exec("BEGIN IMMEDIATE");
    try{const result=await fn();sqlite.exec("COMMIT");return result;}
    catch(error){sqlite.exec("ROLLBACK");throw error;}
  };
  return {sqlite,db,transaction:asyncTransaction,requestLock,async close(){await tail;sqlite.close();}};
}
export function transaction(sqlite, fn) {
  sqlite.exec("BEGIN IMMEDIATE");
  try { const result = fn(); sqlite.exec("COMMIT"); return result; }
  catch (error) { sqlite.exec("ROLLBACK"); throw error; }
}
