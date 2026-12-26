import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {onRequestGet} from "../platform/site/functions/store.js";

const source=readFileSync(new URL("../platform/site/store.html",import.meta.url),"utf8");
const page=(host,body=source)=>onRequestGet({
  request:new Request("https://"+host+"/store?plan=developer"),next:async()=>new Response(body)
});
test("Public pricing keeps the free console and paid plans separate from test checkout",async()=>{
  for(const host of ["id-me.ai","www.id-me.ai"]){
    const response=await page(host);
    assert.equal(response.status,200);
    const html=await response.text();
    assert.match(html,/\$99 /);assert.match(html,/\$499 /);assert.match(html,/#console/);
    for(const tier of ["developer","business"])assert.ok(html.includes("?plan="+tier+"#sales"));
    assert.doesNotMatch(html,/\/api\/store|\/store\.js|Test payments|test card|Sandbox preview/);
    assert.equal((await page(host,source+'<a href="/api/store">oops</a>')).status,302);
  }
  assert.equal(await (await page("preview.invalid")).text(),source);
});
