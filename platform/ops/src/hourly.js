// The persisted slot is the idempotency key. Repeated probes and alarm retries
// cannot move the deadline or invoke the same agent twice for the same hour.
const HOUR = 3600000;
const OFFSET = 17 * 60000;
const due = now => Math.floor((now - OFFSET) / HOUR) * HOUR + OFFSET;
const iso = ms => ms == null ? null : new Date(ms).toISOString();

export class HourlyClock {
  constructor(ctx, run) {
    this.ctx = ctx;
    this.store = ctx.storage;
    this.run = run;
  }

  async fetch() {
    return this.ctx.blockConcurrencyWhile(async () => {
      let last = await this.store.get("last");
      let next = await this.store.getAlarm();
      const now = Date.now();
      // One ledger-checked recovery for a failed slot from the initial
      // deployment, without repeatedly scheduling work on health probes.
      if (last?.result === "failed" && last.slot === due(now) && !last.checked) {
        await this.store.transaction(async tx => {
          last = { ...last, checked: true, result: "checking" };
          await tx.put("last", last);
          await tx.setAlarm(now + 2000);
        });
        next = now + 2000;
      } else if (next == null) {
        const slot = due(now);
        next = last?.slot >= slot ? last.slot + HOUR : now + 2000;
        await this.store.setAlarm(next);
      }
      return Response.json({
        next: iso(next), lastSlot: iso(last?.slot), result: last?.result ?? "waiting"
      });
    });
  }

  async alarm() {
    const slot = due(Date.now());
    const claimed = await this.ctx.blockConcurrencyWhile(() => this.store.transaction(async tx => {
      const last = await tx.get("last");
      if (last?.reset && Date.now() < last.reset) {
        await tx.setAlarm(last.reset);
        return false;
      }
      await tx.setAlarm(Math.max(slot, last?.slot ?? slot) + HOUR);
      if (last?.slot > slot || (last?.slot === slot && last.result !== "checking" && !last.reset)) return false;
      await tx.put("last", { slot, result: "running" });
      return true;
    }));
    if (!claimed) return;
    // Keep network calls outside both the storage transaction and the input lock.
    let result = "failed";
    try {
      const report = await this.run(slot);
      if (report?.ok && ["done", "partial", "review"].includes(report.status)) result = report.status;
    } catch (err) {
      const message = String(err?.message ?? "");
      if (/daily row read limit|D1.*free tier/i.test(message)) result = "database_quota";
      else if (/D1_ERROR/.test(message)) result = "database_error";
      console.error("Hourly ops run failed", iso(slot), result);
    }
    await this.store.transaction(async tx => {
      if ((await tx.get("last"))?.slot !== slot) return;
      await tx.put("last", { slot, result, checked: true });
      // The D1 Free quota replenishes at UTC midnight. Skip blocked hours,
      // then process just the latest due slot and return to the :17 cadence.
      // If this is already the midnight recovery, keep the normal next slot.
      if (result === "database_quota") {
        const day = 24 * HOUR;
        const reset = (Math.floor(slot / day) + 1) * day;
        if (Date.now() < reset) {
          await tx.put("last", { slot, result, checked: true, reset: reset + 30000 });
          await tx.setAlarm(reset + 30000);
        }
      }
    });
  }
}
