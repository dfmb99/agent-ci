import { spawn, execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { cpus, totalmem, platform, release, arch } from "node:os";
import { resolve, join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";
import { addCommit } from "../examples/setup.js";
import { git } from "../packages/execution/git.js";
import { docker } from "../packages/execution/process.js";
import { oneJob, system, until } from "../tests/helpers/system.js";

type System = Awaited<ReturnType<typeof system>>;
type Sample = {
  scenario: string;
  sample: number;
  ms: number;
  status: string;
  queued_ms?: number;
  execution_ms?: number;
  bytes?: number;
};
const samples: Sample[] = [];
const exec = promisify(execFile);
const { values } = parseArgs({
  options: {
    samples: { type: "string", default: "10" },
    output: { type: "string", default: "benchmark-results" },
    compose: { type: "string" },
    scenarios: { type: "string" },
  },
});
const repeats = z.coerce.number().int().min(1).max(100).parse(values.samples);
const selected = values.scenarios?.split(",");
if (values.compose)
  z.string()
    .regex(/^[a-z0-9][a-z0-9_-]*$/)
    .parse(values.compose);
const output = resolve(values.output);
const started = new Date().toISOString();
const inputPaths = (
  await git(
    process.cwd(),
    ["ls-files", "-c", "-o", "--exclude-standard", "-z"],
    4_000_000,
  )
)
  .toString()
  .split("\0")
  .filter((name) => name && !name.startsWith("docs/results/"))
  .sort();
const hash = createHash("sha256");
for (const path of new Set(inputPaths))
  hash
    .update(path)
    .update("\0")
    .update(await readFile(path));
const provenance = {
  started,
  control_plane_git_head: (await git(process.cwd(), ["rev-parse", "HEAD"]))
    .toString()
    .trim(),
  source_manifest_sha256: hash.digest("hex"),
  dirty: Boolean(
    (await git(process.cwd(), ["status", "--porcelain"])).toString().trim(),
  ),
  host: {
    os: platform(),
    release: release(),
    arch: arch(),
    cpu: cpus()[0]?.model,
    threads: cpus().length,
    memory_bytes: totalmem(),
  },
  versions: {
    node: process.version,
    docker: (await docker(["version", "--format", "{{.Server.Version}}"]))
      .toString()
      .trim(),
    engine: (
      await docker([
        "info",
        "--format",
        "{{.OSType}}/{{.Architecture}} {{.NCPU}} CPUs {{.MemTotal}} bytes",
      ])
    )
      .toString()
      .trim(),
  },
  workload: {
    repeats,
    mode: "local Git + Linux Docker + PostgreSQL + S3",
    sleep_seconds: 1.75,
    max_parallel_jobs: 4,
    lease_ms: 12_000,
    worker_crash_lease_ms: 4000,
    reconcile_ms: 200,
    api_clients: [1, 10, 50],
  },
  fixtures: [] as {
    scenario: string;
    image: string;
    commit_sha: string;
    postgres: string;
  }[],
};

const rows = new Map<string, number>();
function sample(
  scenario: string,
  start: number,
  status: string,
  data: Partial<Sample> = {},
) {
  const count = (rows.get(scenario) ?? 0) + 1;
  rows.set(scenario, count);
  samples.push({
    scenario,
    sample: count,
    ms: performance.now() - start,
    status,
    ...data,
  });
}
function startRole(app: System, role: string, slots = 1) {
  return spawn(process.execPath, ["dist/apps/" + role + "/main.js"], {
    env: {
      ...app.env,
      AGENTCI_SLOTS: String(slots),
      AGENTCI_PORT: new URL(app.env.AGENTCI_URL).port,
    },
    stdio: "inherit",
  });
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}
async function terminal(app: System, id: string) {
  return until(async () => {
    const run = await app.engine.getRun(id);
    return run.completed_at ? run : undefined;
  }, 180_000);
}
async function recordFixture(app: System, scenario: string, commit: string) {
  const db = await app.db.query<{ server_version: string }>(
    "SHOW server_version",
  );
  provenance.fixtures.push({
    scenario,
    commit_sha: commit,
    image: app.image,
    postgres: db.rows[0].server_version,
  });
}
async function configureWorkers(app: System, number: number) {
  const children = Array.from({ length: number }, () =>
    startRole(app, "worker"),
  );
  try {
    await until(async () =>
      (await app.engine.liveWorkers()) >= number ? true : undefined,
    );
  } catch (error) {
    await Promise.all(children.map(stop));
    throw error;
  }
  return children;
}
async function runWorkflow(app: System, scenario: string, sha: string) {
  const before = performance.now();
  const accepted = await app.submit(sha);
  const run = await terminal(app, accepted.run_id);
  const wall = performance.now() - before;
  const jobs = await app.engine.listJobs(accepted.run_id);
  sample(scenario, before, run.state, {
    ms: wall,
    bytes: jobs
      .flatMap((job) => job.artifacts)
      .reduce((n, artifact) => n + artifact.bytes, 0),
  });
  const attempts = jobs.flatMap((job) => job.attempts);
  for (const attempt of attempts) {
    sample(scenario + "/attempt", before, attempt.state, {
      ms: Date.parse(attempt.completed_at) - Date.parse(attempt.claimed_at),
      queued_ms: Date.parse(attempt.claimed_at) - Date.parse(attempt.ready_at),
      execution_ms:
        Date.parse(attempt.completed_at) - Date.parse(attempt.started_at),
    });
  }
  if (run.state !== "SUCCEEDED" || attempts.length !== jobs.length)
    throw new Error(scenario + " did not succeed exactly once");
  return jobs;
}
const independent = (count: number, command: string) =>
  "version: 1\nname: timing\njobs:\n" +
  Array.from(
    { length: count },
    (_, i) =>
      "  item" +
      i +
      ': {image: "node:22", commands: [' +
      JSON.stringify(command) +
      "]}\n",
  ).join("");

async function parallel(slots: number) {
  const app = await system({ maxJobs: 4, leaseMs: 12_000 });
  const children: ChildProcess[] = [];
  try {
    children.push(...(await configureWorkers(app, slots)));
    const fixture = await addCommit(app.repo, independent(4, "sleep 1.75"));
    await recordFixture(app, "parallel/" + slots, fixture);
    for (let i = 0; i < repeats; i++)
      await runWorkflow(app, "parallel/" + slots, fixture);
    if (slots === 4) {
      const burst = await addCommit(
        app.repo,
        independent(100, "echo synthetic-job"),
      );
      await recordFixture(app, "100-jobs", burst);
      await runWorkflow(app, "100-jobs", burst);
      const steady = await addCommit(app.repo, oneJob());
      await recordFixture(app, "steady", steady);
      for (let i = 0; i < repeats; i++)
        await runWorkflow(app, "steady", steady);
    }
  } finally {
    await Promise.all(children.map(stop));
    await app.close();
  }
}

async function api() {
  const app = await system({ maxRuns: 100 });
  try {
    const sha = await addCommit(app.repo, oneJob());
    await recordFixture(app, "api", sha);
    for (const concurrency of [1, 10, 50]) {
      for (let trial = 0; trial < repeats; trial++) {
        const ids = await Promise.all(
          Array.from({ length: concurrency }, async () => {
            const time = performance.now();
            try {
              const result = await app.submit(sha);
              sample("submit/" + concurrency, time, "202");
              return result.run_id;
            } catch (error) {
              sample(
                "submit/" + concurrency,
                time,
                String((error as { status?: number }).status ?? "client_error"),
              );
              return "";
            }
          }),
        );
        await Promise.all(
          ids.filter(Boolean).map(async (id) => {
            const time = performance.now();
            try {
              await app.user("/v1/runs/" + id);
              sample("status/" + concurrency, time, "200");
            } catch (error) {
              sample(
                "status/" + concurrency,
                time,
                String((error as { status?: number }).status ?? "client_error"),
              );
            }
          }),
        );
        await Promise.all(
          ids.filter(Boolean).map((id) => app.engine.cancel(id)),
        );
      }
    }
  } finally {
    await app.close();
  }
}

const cacheScript = `const fs = require('node:fs');
const {pbkdf2Sync} = require('node:crypto');
const lock = JSON.parse(fs.readFileSync('dep.lock.json'));
const destination = '.dependency-cache/prepared';
if (!fs.existsSync(destination)) {
  const data = pbkdf2Sync('agentci-fixture', lock.seed, 4500000, 32, 'sha256');
  fs.mkdirSync('.dependency-cache');
  fs.writeFileSync(destination, data.toString('hex'));
}
if (fs.readFileSync(destination, 'utf8') !== lock.expected) process.exit(1);
`;
async function cached() {
  const { pbkdf2Sync } = await import("node:crypto");
  const app = await system({ leaseMs: 12_000 });
  const children: ChildProcess[] = [];
  try {
    children.push(...(await configureWorkers(app, 1)));
    for (let i = 0; i < repeats; i++) {
      const seed = "agentci-dependency-" + i;
      const expected = pbkdf2Sync(
        "agentci-fixture",
        seed,
        4500000,
        32,
        "sha256",
      ).toString("hex");
      const sha = await addCommit(
        app.repo,
        `version: 1
name: cache
jobs:
  verify:
    image: node:22
    commands: ["node offline-dependency.cjs"]
    cache: { path: .dependency-cache, files: [dep.lock.json, offline-dependency.cjs] }
`,
        {
          "dep.lock.json": JSON.stringify({ seed, expected }),
          "offline-dependency.cjs": cacheScript,
        },
      );
      await recordFixture(app, "cache/" + i, sha);
      const cold = await runWorkflow(app, "cache/cold", sha);
      const warm = await runWorkflow(app, "cache/warm", sha);
      if (
        cold[0].attempts[0].cache_result !== "MISS" ||
        warm[0].attempts[0].cache_result !== "HIT"
      )
        throw new Error("Cache control failed");
    }
  } finally {
    await Promise.all(children.map(stop));
    await app.close();
  }
}

async function recovery() {
  const app = await system({ leaseMs: 4000, maxAttempts: 1 });
  const children: ChildProcess[] = [];
  const containers = new Set<string>();
  try {
    const [worker] = await configureWorkers(app, 1);
    const scheduler = startRole(app, "scheduler");
    children.push(worker, scheduler);
    const sha = await addCommit(
      app.repo,
      oneJob('["sleep 4"]').replace(
        "commands:",
        "timeoutSeconds: 30, commands:",
      ),
    );
    await recordFixture(app, "faults", sha);
    const run = await app.submit(sha);
    const attempt = await until(async () => {
      const id = (await app.engine.listJobs(run.run_id))[0].attempts[0]?.id;
      if (!id) return undefined;
      const name = "agentci-" + id;
      containers.add(name);
      return (await docker(["ps", "-q", "--filter", "name=^/" + name + "$"]))
        .toString()
        .trim()
        ? id
        : undefined;
    });
    const crashed = performance.now();
    await stop(worker);
    await stop(scheduler);
    children.push(startRole(app, "scheduler"));
    const result = await terminal(app, run.run_id);
    const failure = (await app.engine.listJobs(run.run_id))[0].attempts[0];
    sample("worker-kill-scheduler-restart", crashed, result.state);
    if (
      failure.id !== attempt ||
      failure.failure_kind !== "LEASE_EXPIRED" ||
      result.state !== "ERROR"
    )
      throw new Error("Crash scenario failed");
    const next = await app.submit(sha);
    const before = performance.now();
    await app.engine.cancel(next.run_id);
    sample("cancel-queued", before, (await terminal(app, next.run_id)).state);
    const apiRestart = performance.now();
    await app.app.close();
    children.push(startRole(app, "api"));
    const persisted = await until(async () => {
      try {
        return await app.user<{ state: string }>("/v1/runs/" + run.run_id);
      } catch {
        return undefined;
      }
    });
    if (persisted.state !== result.state)
      throw new Error("Committed run changed across API restart");
    sample("api-restart", apiRestart, persisted.state);
    children.push(startRole(app, "worker", 4));
    const loadSha = await addCommit(app.repo, independent(8, "sleep 12"));
    const loadRun = await app.submit(loadSha);
    await until(async () =>
      (await app.engine.listJobs(loadRun.run_id)).filter(
        (job) => job.state === "RUNNING",
      ).length >= 2
        ? true
        : undefined,
    );
    const cancelStart = performance.now();
    await app.user("/v1/runs/" + loadRun.run_id + "/cancel", {});
    const cancelled = await terminal(app, loadRun.run_id);
    if (cancelled.state !== "CANCELLED")
      throw new Error("Cancellation under load failed");
    sample("cancel-under-load", cancelStart, cancelled.state);
    if (values.compose) {
      const compose = (...args: string[]) =>
        exec(
          "docker",
          [
            "compose",
            "-p",
            values.compose!,
            "-f",
            "infra/compose.yml",
            ...args,
          ],
          { timeout: 60_000 },
        );
      const restart = performance.now();
      await compose("restart", "postgres");
      await until(async () => {
        try {
          return await app.engine.getRun(run.run_id);
        } catch {
          return undefined;
        }
      });
      sample(
        "postgres-restart",
        restart,
        (await app.engine.getRun(run.run_id)).state,
      );
      const outage = await addCommit(
        app.repo,
        `version: 1
name: outage
jobs:
  output:
    image: node:22
    commands: ["echo payload > result"]
    artifacts: [{name: output, path: result}]
`,
      );
      await compose("stop", "objects");
      try {
        const outageStart = performance.now();
        const submitted = await app.submit(outage);
        const failed = await terminal(app, submitted.run_id);
        if (
          failed.state !== "ERROR" ||
          (await app.engine.listJobs(submitted.run_id))[0].artifacts.length
        ) {
          throw new Error("Object store outage published an invalid result");
        }
        sample("object-store-outage", outageStart, failed.state);
      } finally {
        await compose("start", "objects");
        await until(async () => {
          try {
            await app.store.ready();
            return true;
          } catch {
            return undefined;
          }
        });
      }
    }
  } finally {
    await Promise.all(children.map(stop));
    await Promise.all(
      [...containers].map((name) =>
        docker(["rm", "-f", name]).catch(() => undefined),
      ),
    );
    await app.close();
  }
}

function percentile(values: number[], q: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (sorted.length - 1) * q;
  return (
    sorted[Math.floor(rank)] +
    (sorted[Math.ceil(rank)] - sorted[Math.floor(rank)]) *
      (rank - Math.floor(rank))
  );
}

await mkdir(output, { recursive: true });
try {
  for (const [name, run] of [
    ["one-slot", () => parallel(1)],
    ["four-slots", () => parallel(4)],
    ["cache", cached],
    ["api", api],
    ["recovery", recovery],
  ] as const) {
    if (selected && !selected.includes(name)) continue;
    console.log("Benchmark " + name);
    await run();
  }
} finally {
  const summary = [...rows.keys()].map((scenario) => {
    const group = samples.filter((row) => row.scenario === scenario);
    const values = group.map((row) => row.ms);
    return {
      scenario,
      n: values.length,
      p50_ms: percentile(values, 0.5),
      p95_ms: percentile(values, 0.95),
      p99_ms: percentile(values, 0.99),
      queue_p95_ms: percentile(
        group.flatMap((row) => row.queued_ms ?? []),
        0.95,
      ),
      outcome_counts: Object.fromEntries(
        [...new Set(group.map((row) => row.status))].map((status) => [
          status,
          group.filter((row) => row.status === status).length,
        ]),
      ),
    };
  });
  const numerator = summary.find(
    (row) => row.scenario === "parallel/1",
  )?.p50_ms;
  const denominator = summary.find(
    (row) => row.scenario === "parallel/4",
  )?.p50_ms;
  const cold = summary.find((row) => row.scenario === "cache/cold")?.p50_ms;
  const warm = summary.find((row) => row.scenario === "cache/warm")?.p50_ms;
  const conclusions = {
    parallel_speedup: numerator && denominator ? numerator / denominator : null,
    warm_cache_ms_saved: cold && warm ? cold - warm : null,
  };
  const columns = [
    "scenario",
    "sample",
    "ms",
    "status",
    "queued_ms",
    "execution_ms",
    "bytes",
  ] as const;
  const csv =
    [
      columns.join(","),
      ...samples.map((row) => columns.map((col) => row[col] ?? "").join(",")),
    ].join("\n") + "\n";
  const lines = summary.map(
    (row) =>
      "| " +
      row.scenario +
      " | " +
      row.n +
      " | " +
      row.p50_ms?.toFixed(2) +
      " | " +
      row.p95_ms?.toFixed(2) +
      " | " +
      row.p99_ms?.toFixed(2) +
      " | " +
      (row.queue_p95_ms?.toFixed(2) ?? "—") +
      " |",
  );
  const table = [
    "# Local benchmark",
    "",
    "Started " + started,
    "",
    "Milliseconds. Attempt rows report claim-to-end time.",
    "",
    "| Scenario | n | p50 | p95 | p99 | Queue p95 |",
    "|---|---:|---:|---:|---:|---:|",
    ...lines,
    "",
    "Median parallel speedup: " +
      (conclusions.parallel_speedup?.toFixed(2) ?? "unavailable") +
      "×",
    "Median warm-cache time saved: " +
      (conclusions.warm_cache_ms_saved?.toFixed(2) ?? "unavailable") +
      " ms.",
    "",
  ].join("\n");
  await Promise.all([
    writeFile(join(output, "samples.csv"), csv),
    writeFile(
      join(output, "results.json"),
      JSON.stringify({ provenance, summary, conclusions, samples }, null, 2) +
        "\n",
    ),
    writeFile(join(output, "summary.md"), table),
  ]);
  console.log("Benchmark evidence saved to " + output);
}
