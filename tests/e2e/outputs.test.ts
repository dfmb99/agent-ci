import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, test } from "vitest";
import { addCommit } from "../../examples/setup.js";
import { sha256 } from "../../packages/core/workflow.js";
import { validatePayload } from "../../packages/execution/archive.js";
import { collectExpiredObjects } from "../../packages/storage/retention.js";
import { system, until, oneJob } from "../helpers/system.js";

const workflow = `version: 1
name: artifacts
jobs:
  build:
    image: node:22
    commands:
      - mkdir -p dist
      - cp input.lock dist/verified
    artifacts:
      - {name: product, path: dist}
  unit:
    needs: [build]
    image: node:22
    inputs:
      - {job: build, artifact: product, destination: imported}
    cache: {path: .cache, files: [input.lock]}
    commands:
      - cmp imported/verified input.lock
      - if test ! -f .cache/value; then mkdir -p .cache; cp input.lock .cache/value; fi
      - cmp .cache/value input.lock
  isolated:
    image: node:22
    commands:
      - test ! -d dist
      - test "$(cat /sys/fs/cgroup/pids.max)" = 128
      - test "$(cat /sys/fs/cgroup/memory.max)" = 268435456
      - grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status
      - grep -Eq '^CapEff:[[:space:]]+0000000000000000$' /proc/self/status
      - test "$(ls /sys/class/net)" = lo
`;

test("authorized immutable artifacts, dependency transfer, exact cache hits and invalidation on real S3", async () => {
  const app = await system({ leaseMs: 12_000 });
  const worker = spawn(process.execPath, ["dist/apps/worker/main.js"], {
    env: { ...app.env, AGENTCI_SLOTS: "2" },
    stdio: "inherit",
  });
  try {
    async function verify(sha: string) {
      const { run_id } = await app.submit(sha);
      await until(
        async () => (await app.engine.getRun(run_id)).completed_at ?? undefined,
      );
      const run = await app.engine.getRun(run_id);
      const jobs = await app.engine.listJobs(run_id);
      expect(run, JSON.stringify(jobs)).toMatchObject({ state: "SUCCEEDED" });
      return jobs;
    }
    const original = await addCommit(app.repo, workflow, {
      "input.lock": "dep-v1\n",
    });
    const changed = await addCommit(app.repo, workflow, {
      "input.lock": "dep-v2\n",
    });
    const cold = await verify(original);
    const warm = await verify(original);
    const invalidated = await verify(changed);
    const attempt = (jobs: Awaited<ReturnType<typeof app.engine.listJobs>>) =>
      jobs.find((job) => job.name === "unit")?.attempts[0];
    expect(attempt(cold)).toMatchObject({ cache_result: "MISS" });
    expect(attempt(warm)).toMatchObject({ cache_result: "HIT" });
    expect(attempt(invalidated)).toMatchObject({ cache_result: "MISS" });

    const artifact = cold.find((job) => job.name === "build")?.artifacts[0];
    const uri = app.env.AGENTCI_URL + "/v1/artifacts/" + artifact.id;
    expect((await fetch(uri)).status).toBe(401);
    const response = await fetch(uri, {
      headers: { authorization: "Bearer " + app.env.AGENTCI_USER_TOKEN },
    });
    expect(response.status).toBe(200);
    const data = Buffer.from(await response.arrayBuffer());
    expect(sha256(data)).toBe(artifact.digest);
    expect(
      (await validatePayload(data))
        .find((item) => item.name === "payload/verified")
        ?.data.toString(),
    ).toBe("dep-v1\n");

    const current = await app.engine.artifact(artifact.id);
    await expect(
      app.store.read({ ...current, digest: "a".repeat(64) }),
    ).rejects.toThrow("checksum mismatch");
    const abandoned = await app.store.stage(artifact.id, data);
    expect(
      await collectExpiredObjects(
        app.engine,
        app.store,
        Date.now() + 25 * 3600 * 1000,
      ),
    ).toBeGreaterThanOrEqual(1);
    await expect(app.store.read(abandoned)).rejects.toThrow();
    await expect(app.store.read(current)).resolves.toEqual(data);

    const metrics = await (
      await fetch(app.env.AGENTCI_URL + "/metrics")
    ).text();
    expect(metrics).toContain('agentci_state{dimension="cache",state="HIT"} 1');
    expect(metrics).toContain("agentci_execution_p95_seconds");
  } finally {
    const exited = once(worker, "exit");
    worker.kill();
    await exited;
    await app.close();
  }
}, 70_000);

test("rejects symlink output and keeps failed branches from releasing dependents", async () => {
  const app = await system({ leaseMs: 12_000 });
  const worker = spawn(process.execPath, ["dist/apps/worker/main.js"], {
    env: app.env,
    stdio: "inherit",
  });
  try {
    const sha = await addCommit(
      app.repo,
      `version: 1
name: qa
jobs:
  build:
    image: node:22
    commands: ["ln -s /etc/passwd output"]
    artifacts: [{name: bad, path: output}]
  blocked:
    image: node:22
    needs: [build]
    commands: ["exit 42"]
  independent:
    image: node:22
    commands: ["echo still-runs"]
`,
    );
    const { run_id } = await app.submit(sha);
    await until(
      async () => (await app.engine.getRun(run_id)).completed_at ?? undefined,
    );
    expect(await app.engine.listJobs(run_id)).toMatchObject([
      { name: "blocked", state: "SKIPPED", attempts: [] },
      {
        name: "build",
        state: "FAILED",
        artifacts: [],
        attempts: [{ failure_kind: "OUTPUT_INVALID" }],
      },
      { name: "independent", state: "SUCCEEDED" },
    ]);
    const limited = await addCommit(
      app.repo,
      oneJob(
        '["node -e \\"let a=[]; while(true) a.push(Buffer.alloc(10485760, 1))\\""]',
      ),
    );
    const memory = await app.submit(limited);
    await until(
      async () =>
        (await app.engine.getRun(memory.run_id)).completed_at ?? undefined,
    );
    expect(await app.engine.listJobs(memory.run_id)).toMatchObject([
      { state: "FAILED", attempts: [{ failure_kind: "RESOURCE_LIMIT" }] },
    ]);
  } finally {
    const exited = once(worker, "exit");
    worker.kill();
    await exited;
    await app.close();
  }
}, 70_000);
