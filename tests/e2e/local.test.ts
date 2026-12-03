import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { addCommit, workflowPath } from "../../examples/setup.js";
import { system, oneJob } from "../helpers/system.js";

const exec = promisify(execFile);

test("CLI reports successful and failing immutable revisions executed in Docker", async () => {
  const app = await system({ leaseMs: 12_000 });
  const worker = spawn(process.execPath, ["dist/apps/worker/main.js"], {
    env: app.env,
    stdio: "inherit",
  });
  try {
    const passing = await addCommit(
      app.repo,
      oneJob(
        '["test $(id -u) = 1000", "test ! -S /var/run/docker.sock", "echo via-worker"]',
      ),
    );
    const failing = await addCommit(
      app.repo,
      oneJob('["echo expected-failure >&2", "exit 5", "echo should-not-run"]'),
    );
    const submit = (sha: string) =>
      exec(
        process.execPath,
        [
          "dist/apps/cli/main.js",
          "submit",
          "demo",
          sha,
          workflowPath,
          "--wait",
        ],
        { env: app.env, timeout: 30_000 },
      );
    const result = JSON.parse((await submit(passing)).stdout);
    expect(result).toMatchObject({
      commit_sha: passing,
      state: "SUCCEEDED",
      required_checks_passed: true,
    });
    expect(result.jobs[0].image_digest).toBe(app.image);
    await expect(
      app.user("/v1/jobs/" + result.jobs[0].id + "/logs"),
    ).resolves.toMatchObject({
      records: expect.arrayContaining([
        expect.objectContaining({ stream: "stdout", text: "via-worker" }),
      ]),
    });
    try {
      await submit(failing);
      throw new Error("CLI accepted a failing required check");
    } catch (error) {
      expect(error).toMatchObject({ code: 1 });
      const stdout = (error as { stdout: string }).stdout;
      expect(JSON.parse(stdout)).toMatchObject({
        commit_sha: failing,
        state: "FAILED",
        required_checks_passed: false,
        jobs: [{ attempts: [{ failure_kind: "TEST_FAILURE", exit_code: 5 }] }],
      });
    }
  } finally {
    const stopped = once(worker, "exit");
    worker.kill();
    await stopped;
    await app.close();
  }
});
