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
      const last = await this.store.get("last");
      let next = await this.store.getAlarm();
      const now = Date.now();
      if (next == null) {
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
      await tx.setAlarm(Math.max(slot, last?.slot ?? slot) + HOUR);
      if (last?.slot >= slot) return false;
      await tx.put("last", { slot, result: "running" });
      return true;
    }));
    if (!claimed) return;
    // Keep network calls outside both the storage transaction and the input lock.
    let result = "failed";
    try {
      const report = await this.run(slot);
      if (report?.ok && ["done", "partial"].includes(report.status)) result = report.status;
    } catch {
      console.error("Hourly ops run failed", iso(slot));
    }
    await this.store.transaction(async tx => {
      if ((await tx.get("last"))?.slot === slot) await tx.put("last", { slot, result });
    });
  }
}
