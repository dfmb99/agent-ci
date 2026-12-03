import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { createServer } from "../../apps/api/server.js";
import { Engine } from "../../packages/persistence/engine.js";
import { connect, migrate } from "../../packages/persistence/database.js";
import { loadPolicy } from "../../packages/core/config.js";
import { client } from "../../packages/contracts/client.js";
import { S3Store } from "../../packages/storage/s3.js";
import {
  newRepository,
  nodeImage,
  workflowPath,
} from "../../examples/setup.js";

export async function until<T>(
  probe: () => Promise<T | undefined>,
  timeout = 20_000,
): Promise<T> {
  const deadline = performance.now() + timeout;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await setTimeout(80);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for expected state");
}

export async function system(
  options: {
    maxRuns?: number;
    maxJobs?: number;
    leaseMs?: number;
    maxAttempts?: number;
  } = {},
) {
  const temp = await mkdtemp(join(tmpdir(), "agentci-test-"));
  const repo = await newRepository(temp);
  const database = "agentci_test_" + randomBytes(8).toString("hex");
  const url = new URL(
    process.env.DATABASE_URL ??
      "postgres://agentci:local-dev-only@127.0.0.1:55432/agentci",
  );
  const admin = connect(url.href);
  await admin.query("CREATE DATABASE " + database);
  url.pathname = "/" + database;
  const db = connect(url.href);
  const image = await nodeImage();
  const policyFile = join(temp, "policy.json");
  await writeFile(
    policyFile,
    JSON.stringify({
      repositories: {
        demo: {
          path: repo,
          workflows: [workflowPath],
          github: { fullName: "trusted/demo", ref: "refs/heads/main" },
        },
      },
      images: { "node:22": image },
      leaseMs: 3_000,
      reconcileMs: 200,
      ...options,
    }),
  );
  const policy = await loadPolicy(policyFile);
  await migrate(db);
  const engine = new Engine(db, policy);
  await engine.seed();
  const userToken = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  const bucket = database.replaceAll("_", "-");
  const store = new S3Store(bucket);
  await store.initialize(true);
  const githubSecret = randomBytes(32).toString("hex");
  const app = createServer(
    engine,
    { user: userToken, worker: workerToken },
    store,
    githubSecret,
  );
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const env = {
    ...process.env,
    AGENTCI_URL: address,
    AGENTCI_USER_TOKEN: userToken,
    AGENTCI_WORKER_TOKEN: workerToken,
    AGENTCI_POLICY: policyFile,
    DATABASE_URL: url.href,
    AGENTCI_S3_BUCKET: bucket,
  };
  const user = client(userToken, address);
  return {
    engine,
    store,
    githubSecret,
    db,
    repo,
    env,
    image,
    app,
    user,
    workers: client(workerToken, address),
    submit: (sha: string, key?: string) =>
      user<{ run_id: string }>("/v1/runs", {
        repository: "demo",
        commit_sha: sha,
        workflow_path: workflowPath,
        idempotency_key: key,
      }),
    close: async () => {
      await app.close();
      await db.end();
      try {
        await admin.query("DROP DATABASE " + database + " WITH (FORCE)");
        await store.disposeTestBucket();
      } finally {
        store.close();
        await admin.end();
        await rm(temp, { recursive: true, force: true });
      }
    },
  };
}

export const oneJob = (commands = "[echo ok]") =>
  'version: 1\nname: qa\njobs:\n  main: {image: "node:22", commands: ' +
  commands +
  "}\n";
