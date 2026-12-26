import test from "node:test";
import assert from "node:assert/strict";
import { HourlyClock } from "./hourly.js";

function fixture(t, at = "2026-12-26T23:24:00Z") {
  let now = Date.parse(at), alarm = null;
  t.mock.method(Date, "now", () => now);
  const entries = new Map();
  const storage = {
    get: key => entries.get(key),
    put: (key, value) => entries.set(key, value),
    getAlarm: () => alarm, setAlarm: next => { alarm = next; },
    transaction: fn => fn(storage)
  };
  const ctx = { storage, blockConcurrencyWhile: fn => fn() };
  const calls = [];
  const clock = new HourlyClock(ctx, async slot => { calls.push(slot); return { ok: true, status: "done" }; });
  return { clock, calls, status: async () => (await clock.fetch()).json(),
    advance: ms => { now += ms; }, fire() { alarm = null; return clock.alarm(); } };
}

test("initial probes arm once and the alarm realigns to minute 17 across midnight", async t => {
  const f = fixture(t);
  const first = await f.status();
  assert.equal(first.next, "2026-12-26T23:24:02.000Z");
  f.advance(1000);
  assert.deepEqual(await f.status(), first);
  assert.deepEqual(f.calls, []);
  f.advance(1000);
  await f.fire();
  assert.deepEqual(await f.status(), { next:"2026-12-27T00:17:00.000Z", lastSlot:"2026-12-26T23:17:00.000Z", result:"done" });
  await f.fire();
  assert.equal(f.calls.length, 1);
  f.advance(3600000);
  await f.fire();
  assert.equal(f.calls.length, 2);
});
test("a delayed wakeup runs only the most recent due UTC slot", async t => {
  const f = fixture(t, "2026-12-26T00:05:00Z");
  await f.fire();
  f.advance(5 * 3600000);
  await f.fire();
  assert.deepEqual(f.calls, [Date.parse("2026-12-25T23:17Z"), Date.parse("2026-12-26T04:17Z")]);
});
test("the next alarm survives errors and the failed slot is not duplicated", async t => {
  const f = fixture(t);
  t.mock.method(console,"error",()=>{});
  let calls = 0;
  f.clock.run = async () => { calls++; throw Error("failed"); };
  await f.fire();
  await f.fire();
  assert.equal(calls, 1);
  assert.equal((await f.status()).result, "failed");
  assert.equal((await f.status()).next,"2026-12-27T00:17:00.000Z");
  f.clock.run = async () => ({ ok:true, status:"partial" });
  f.advance(3600000);
  await f.fire();
  assert.equal((await f.status()).result, "partial");
});

test("initial rollout checks an unconfirmed failure once, then defers to UTC reset under D1 quota", async t => {
  const f = fixture(t);
  t.mock.method(console,"error",()=>{});
  const slot = Date.parse("2026-12-26T23:17:00Z");
  await f.clock.store.put("last",{slot,result:"failed"});
  await f.clock.store.setAlarm(slot + 3600000);
  f.clock.run = async () => { throw Error("D1_ERROR: daily row read limit"); };
  const first=await f.status();
  assert.equal(first.result,"checking");
  f.advance(500);
  assert.deepEqual(await f.status(),first);
  await f.fire();
  const status=await f.status();
  assert.equal(status.result,"database_quota");
  assert.equal(status.next,"2026-12-27T00:00:30.000Z");
  assert.deepEqual(await f.status(),status);
  await f.fire();
  assert.deepEqual(await f.status(),status);
  f.advance(36*60000+30000);
  f.clock.run = async slot => {f.calls.push(slot);return {ok:true,status:"done"};};
  await f.fire();
  await f.fire();
  assert.deepEqual(f.calls, [slot]);
  assert.equal((await f.status()).next,"2026-12-27T00:17:00.000Z");
});

test("a daily quota pause advances to the last due hour without a backlog", async t => {
  const f = fixture(t, "2026-12-26T17:17:00Z");
  t.mock.method(console,"error",()=>{});
  f.clock.run = async () => {throw Error("D1_ERROR: exceeded D1's free tier daily row read limit");};
  await f.fire();
  assert.equal((await f.status()).next,"2026-12-27T00:00:30.000Z");
  f.advance((6*60+43)*60000+30000);
  f.clock.run = async slot => { f.calls.push(slot);return {ok:true,status:"review"}; };
  await f.fire();
  assert.deepEqual(f.calls,[Date.parse("2026-12-26T23:17:00Z")]);
  assert.equal((await f.status()).next,"2026-12-27T00:17:00.000Z");
});
