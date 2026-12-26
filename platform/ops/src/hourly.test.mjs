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
