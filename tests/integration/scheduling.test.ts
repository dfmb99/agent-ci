import { setTimeout } from "node:timers/promises";
import { expect, test } from "vitest";
import { addCommit } from "../../examples/setup.js";
import type { Claim, WorkerIdentity } from "../../packages/contracts/worker.js";
import { client } from "../../packages/contracts/client.js";
import { Engine } from "../../packages/persistence/engine.js";
import { oneJob, system, until } from "../helpers/system.js";

const capacity = { slots: 1, cpu: 1, memoryMiB: 256 };
const ok = { state: "SUCCEEDED", exitCode: 0 };
const fence = (worker: WorkerIdentity, claim: Claim) => ({
  ...worker,
  leaseToken: claim.leaseToken,
});
const fanout = (jobs: number) =>
  "version: 1\nname: qa\njobs:\n" +
  Array.from(
    { length: jobs },
    (_, i) => "  job" + i + ': {image: "node:22", commands: ["echo ok"]}\n',
  ).join("");

test("authorization, atomic idempotent submission and quota admission", async () => {
  const app = await system({ maxRuns: 1 });
  try {
    const sha = await addCommit(app.repo, oneJob());
    const next = await addCommit(app.repo, oneJob("[echo changed]"));
    const races = await Promise.all(
      Array.from({ length: 12 }, () => app.submit(sha, "same")),
    );
    expect(new Set(races.map((reply) => reply.run_id)).size).toBe(1);
    await expect(app.submit(next, "same")).rejects.toMatchObject({
      status: 409,
    });
    await expect(app.submit(next, "other")).rejects.toMatchObject({
      status: 429,
    });
    await expect(
      client("invalid", app.env.AGENTCI_URL)("/v1/runs/" + races[0].run_id),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      app.workers("/v1/runs/" + races[0].run_id),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      app.user("/v1/workers/register", capacity),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      app.user("/v1/runs", {
        repository: "private",
        commit_sha: sha,
        workflow_path: ".agentci/workflow.yml",
      }),
    ).rejects.toMatchObject({ status: 404 });
    const unsafe = await addCommit(
      app.repo,
      oneJob().replace('"node:22"', '"unapproved:latest"'),
    );
    await expect(app.submit(unsafe, "unsafe")).rejects.toMatchObject({
      status: 400,
    });
    await app.user("/v1/runs/" + races[0].run_id + "/cancel", {});
    const contenders = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => app.submit(next, "racer-" + i)),
    );
    expect(
      contenders.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      contenders.filter(
        (result) =>
          result.status === "rejected" && result.reason.status === 429,
      ),
    ).toHaveLength(9);
  } finally {
    await app.close();
  }
});

test("100 jobs, competing claimers on two engine instances, slot quotas and duplicate completion", async () => {
  const app = await system({ maxJobs: 4, leaseMs: 10_000 });
  try {
    const { run_id } = await app.submit(await addCommit(app.repo, fanout(100)));
    const other = new Engine(app.db, app.engine.policy);
    const workers = await Promise.all(
      Array.from({ length: 8 }, () =>
        app.workers<WorkerIdentity>("/v1/workers/register", capacity),
      ),
    );
    const claimed = new Set<string>();
    for (let wave = 0; wave < 25; wave++) {
      const pairs = (
        await Promise.all(
          workers.map(async (worker, i) => ({
            worker,
            engine: i % 2 ? other : app.engine,
            claim: await (i % 2 ? other : app.engine).claim(worker),
          })),
        )
      ).filter((item) => item.claim !== null);
      expect(pairs).toHaveLength(4);
      await Promise.all(
        pairs.map(async ({ worker, engine, claim }) => {
          expect(claimed.has(claim!.jobId)).toBe(false);
          claimed.add(claim!.jobId);
          expect(await engine.claim(worker)).toBeNull();
          const identity = fence(worker, claim!);
          const result = await Promise.allSettled(
            [engine, other].map((owner) =>
              owner.complete(claim!.attemptId, {
                identity,
                outcome: { state: "SUCCEEDED", exitCode: 0 },
                logs: [],
              }),
            ),
          );
          expect(
            result.filter((item) => item.status === "fulfilled"),
          ).toHaveLength(1);
          expect(
            result.find((item) => item.status === "rejected"),
          ).toMatchObject({ reason: { status: 409 } });
        }),
      );
    }
    expect(claimed.size).toBe(100);
    expect(await app.engine.getRun(run_id)).toMatchObject({
      state: "SUCCEEDED",
    });
    const {
      rows: [total],
    } = await app.db.query(
      "SELECT count(*)::int AS n FROM attempts WHERE state='SUCCEEDED'",
    );
    expect(total.n).toBe(100);
  } finally {
    await app.close();
  }
}, 60_000);

test("expiry, stale tokens, retry budget, drain and both cancellation race orderings", async () => {
  const app = await system({ leaseMs: 1500, maxAttempts: 2 });
  try {
    const sha = await addCommit(app.repo, oneJob());
    const { run_id } = await app.submit(sha);
    const a = await app.workers<WorkerIdentity>(
      "/v1/workers/register",
      capacity,
    );
    const b = await app.workers<WorkerIdentity>(
      "/v1/workers/register",
      capacity,
    );
    const claim = async (worker: WorkerIdentity) => {
      const { claim } = await app.workers<{ claim: Claim | null }>(
        "/v1/workers/claim",
        worker,
      );
      return claim ?? undefined;
    };
    const first = await until(() => claim(a));
    const old = fence(a, first);
    await expect(
      app.workers(
        "/v1/attempts/" + first.attemptId + "/heartbeat",
        fence(b, first),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await app.workers("/v1/workers/drain", a);
    await setTimeout(1550);
    const renew = () =>
      app.workers("/v1/attempts/" + first.attemptId + "/heartbeat", old);
    await expect(renew()).rejects.toMatchObject({ status: 409 });
    const rival = new Engine(app.db, app.engine.policy);
    expect(
      (await Promise.all([app.engine.reconcile(), rival.reconcile()])).sort(),
    ).toEqual([0, 1]);
    expect(await claim(a)).toBeUndefined();
    const second = await until(() => claim(b));
    expect(second.number).toBe(2);
    const done = (attempt: Claim, identity: ReturnType<typeof fence>) =>
      app.workers("/v1/attempts/" + attempt.attemptId + "/complete", {
        identity,
        outcome: ok,
        logs: [],
      });
    await expect(done(first, old)).rejects.toMatchObject({ status: 409 });
    await expect(
      app.workers("/v1/attempts/" + second.attemptId + "/complete", {
        identity: fence(b, second),
        outcome: { state: "ERROR", failure: "INFRASTRUCTURE" },
        logs: [],
      }),
    ).resolves.toMatchObject({ state: "ERROR", retry: false });
    expect(await app.engine.getRun(run_id)).toMatchObject({ state: "ERROR" });
    const abort = await app.submit(sha);
    const leased = await until(() => claim(b));
    expect((await app.engine.cancel(abort.run_id)).state).toBe("RUNNING");
    expect(
      await app.engine.heartbeat(leased.attemptId, fence(b, leased)),
    ).toMatchObject({ cancel: true });
    await expect(done(leased, fence(b, leased))).resolves.toMatchObject({
      state: "CANCELLED",
    });
    expect((await app.engine.cancel(abort.run_id)).state).toBe("CANCELLED");
    const finished = await app.submit(sha);
    const last = await until(() => claim(b));
    await done(last, fence(b, last));
    expect((await app.engine.cancel(finished.run_id)).state).toBe("SUCCEEDED");
  } finally {
    await app.close();
  }
});
