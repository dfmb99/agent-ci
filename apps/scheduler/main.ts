import { setTimeout } from "node:timers/promises";
import { loadPolicy } from "../../packages/core/config.js";
import { connect, migrate } from "../../packages/persistence/database.js";
import { Engine } from "../../packages/persistence/engine.js";
import { S3Store } from "../../packages/storage/s3.js";
import { collectExpiredObjects } from "../../packages/storage/retention.js";
import { initTracing, span } from "../../packages/telemetry/tracing.js";

const stopTracing = initTracing();

const policy = await loadPolicy();
const db = connect();
await migrate(db);
const engine = new Engine(db, policy);
const stop = new AbortController();
for (const event of ["SIGINT", "SIGTERM"] as const)
  process.once(event, () => stop.abort());

const store = new S3Store();
const retention = (async () => {
  while (!stop.signal.aborted) {
    try {
      await span("agentci.retention", () =>
        collectExpiredObjects(engine, store),
      );
    } catch {
      console.error("AgentCI retention unavailable; retrying");
    }
    await setTimeout(60_000, undefined, { signal: stop.signal }).catch(
      () => undefined,
    );
  }
  store.close();
})();

while (!stop.signal.aborted) {
  try {
    await span("agentci.reconcile", () => engine.reconcile());
  } catch {
    console.error("AgentCI reconciliation unavailable; retrying");
  }
  await setTimeout(policy.reconcileMs, undefined, {
    signal: stop.signal,
  }).catch(() => undefined);
}
await retention;
await db.end();
await stopTracing();
