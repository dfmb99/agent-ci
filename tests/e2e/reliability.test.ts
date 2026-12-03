import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { expect, test } from "vitest";
import { addCommit } from "../../examples/setup.js";
import { docker } from "../../packages/execution/process.js";
import { system, oneJob, until } from "../helpers/system.js";

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

test("real worker crash, scheduler restart, container recovery, active cancellation and timeout", async () => {
  const app = await system({ leaseMs: 4000 });
  const children: ChildProcess[] = [];
  const start = (role: string) => {
    const child = spawn(process.execPath, ["dist/apps/" + role + "/main.js"], {
      env: app.env,
      stdio: "inherit",
    });
    children.push(child);
    return child;
  };
  const workloads = new Set<string>();
  async function running(run: string) {
    return until(async () => {
      const jobs = await app.engine.listJobs(run);
      const attempt = jobs[0]?.attempts.at(-1)?.id as string | undefined;
      if (!attempt) return undefined;
      const name = "agentci-" + attempt;
      workloads.add(name);
      const result = await docker([
        "ps",
        "-q",
        "--filter",
        "name=^/" + name + "$",
      ]);
      if (result.toString().trim()) return name;
      return undefined;
    });
  }
  try {
    const pause = await addCommit(
      app.repo,
      oneJob('["sleep 4", "echo recovered"]').replace(
        "commands:",
        "timeoutSeconds: 12, commands:",
      ),
    );
    const worker = start("worker");
    const originalScheduler = start("scheduler");
    const first = await app.submit(pause);
    await running(first.run_id);
    await kill(originalScheduler);
    await kill(worker);
    start("scheduler");
    start("worker");
    const terminal = await until(async () => {
      const record = await app.engine.getRun(first.run_id);
      if (record.completed_at) return record;
      return undefined;
    });
    expect(terminal.state).toBe("SUCCEEDED");
    const jobs = await app.engine.listJobs(first.run_id);
    for (const attempt of jobs[0].attempts)
      workloads.add("agentci-" + attempt.id);
    expect(jobs[0].attempts).toMatchObject([
      { state: "ERROR", failure_kind: "LEASE_EXPIRED" },
      { state: "SUCCEEDED" },
    ]);

    const second = await app.submit(pause);
    const active = await running(second.run_id);
    await app.user("/v1/runs/" + second.run_id + "/cancel", {});
    await until(async () =>
      (await app.engine.getRun(second.run_id)).state === "CANCELLED"
        ? true
        : undefined,
    );
    expect(
      (await docker(["ps", "-q", "--filter", "name=^/" + active + "$"]))
        .toString()
        .trim(),
    ).toBe("");

    const timeout = await addCommit(
      app.repo,
      oneJob('["sleep 15"]').replace(
        "commands:",
        "timeoutSeconds: 2, commands:",
      ),
    );
    const third = await app.submit(timeout);
    await until(
      async () =>
        (await app.engine.getRun(third.run_id)).completed_at ?? undefined,
    );
    expect(await app.engine.listJobs(third.run_id)).toMatchObject([
      { state: "FAILED", attempts: [{ failure_kind: "TIMEOUT" }] },
    ]);
  } finally {
    await Promise.all(children.map(kill));
    await Promise.all(
      [...workloads].map((name) =>
        docker(["rm", "-f", name]).catch(() => undefined),
      ),
    );
    await app.close();
  }
}, 70_000);
