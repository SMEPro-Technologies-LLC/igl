import {test} from "node:test";
import assert from "node:assert/strict";
import {compare,example,fingerprint} from "../platform/site/studio-check.js";

test("Example and real files use the same comparison",async()=>{
  assert.equal((await example(false)).problem,"");
  assert.equal((await example(true)).match,false);
  const report=new Blob(["my report"]);
  const hash=await fingerprint(await report.arrayBuffer());
  const f={id:"s",p5:"100",form:"pr",period:"2026-11",file:"r.txt",approved_by:"A",approved_at:"2026-12-02",hash};
  const event={submission_id:f.id,p5:f.p5,actor:"A",event:"filing_approved",detail:{form:f.form,period:f.period,hash}};
  const check=(changes={},filing=f)=>compare(new Blob([JSON.stringify({
    filing,log:[event],chain:{ok:true,n:2},exported_at:f.approved_at,...changes
  })]),report);
  assert.equal((await check()).problem,"");
  for(const edit of [{log:[]},{chain:{ok:false}},...["p5","submission_id","actor","detail"].map(k=>({log:[{...event,[k]:"wrong"}]}))])
    assert.ok((await check(edit)).problem);
  for(const edit of [{period:"2026-10"},{validation_errors:["bad"]},{status:"rejected"},{approved_by:null}]){
    assert.ok((await check({},{...f,...edit})).problem);
  }
  await assert.rejects(compare(report,report),/Download record/);
  await assert.rejects(compare(report,new Blob()),/content/);
});

import {execFileSync} from "node:child_process";
test("Studio Developer uses the production handler with isolated providers",()=>{
  execFileSync(process.execPath,["gateway/store-live.test.mjs","--developer"],{timeout:30000});
});
