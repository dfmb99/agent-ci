import { z } from "zod";
import { loadPolicy, requireEnv } from "../../packages/core/config.js";
import { runWorker } from "./worker.js";
import { initTracing } from "../../packages/telemetry/tracing.js";

const stopTracing = initTracing();

const policy = await loadPolicy();
const token = requireEnv("AGENTCI_WORKER_TOKEN");
const slots = z.coerce
  .number()
  .int()
  .min(1)
  .max(32)
  .parse(process.env.AGENTCI_SLOTS ?? 1);
const stop = new AbortController();
for (const event of ["SIGINT", "SIGTERM"] as const)
  process.once(event, () => stop.abort());
await runWorker(policy, token, slots, stop.signal);
await stopTracing();
