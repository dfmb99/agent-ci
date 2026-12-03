import { loadPolicy, serverTokens } from "../../packages/core/config.js";
import { connect, migrate } from "../../packages/persistence/database.js";
import { Engine } from "../../packages/persistence/engine.js";
import { createServer } from "./server.js";
import { S3Store } from "../../packages/storage/s3.js";
import { initTracing } from "../../packages/telemetry/tracing.js";

const stopTracing = initTracing();

const policy = await loadPolicy();
const tokens = serverTokens();
const db = connect();
await migrate(db);
const engine = new Engine(db, policy);
await engine.seed();
const store = new S3Store();
await store.initialize(
  process.env.AGENTCI_S3_CREATE_BUCKET === "1" || !process.env.AGENTCI_S3_URL,
);
const app = createServer(
  engine,
  tokens,
  store,
  process.env.AGENTCI_GITHUB_SECRET,
);
await app.listen({
  host: "127.0.0.1",
  port: Number(process.env.AGENTCI_PORT ?? 8787),
});
console.log("AgentCI listening at " + app.listeningOrigin);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close().then(async () => {
      store.close();
      await db.end();
      await stopTracing();
    });
  });
