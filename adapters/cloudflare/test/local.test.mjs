import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { unstable_dev } from "wrangler";

process.env.WRANGLER_SEND_METRICS = "false";
if (process.platform === "win32")
  throw new Error(
    "Run the Cloudflare Container suite on native Linux, WSL or macOS.",
  );

test(
  "local Workerd queues, SQLite Durable Objects, R2 and Docker run the Cloudflare fixture",
  {
    timeout: 210000,
  },
  async () => {
    const persistTo = await mkdtemp(join(tmpdir(), "agentci-cloudflare-"));
    const token = randomBytes(32).toString("hex");
    let worker;
    const start = () =>
      unstable_dev(resolve("src/worker.ts"), {
        config: resolve("wrangler.jsonc"),
        local: true,
        ip: "127.0.0.1",
        port: 0,
        logLevel: "warn",
        persistTo,
        vars: { AGENTCI_TOKEN: token },
        experimental: {
          forceLocal: true,
          enableContainers: true,
          disableExperimentalWarning: true,
          showInteractiveDevSession: false,
        },
      });
    const call = (path, body) =>
      worker.fetch(path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer " + token,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
    async function submit(key, variant) {
      const response = await call("/v1/runs", {
        idempotency_key: key,
        variant,
      });
      assert.equal(response.status, 202, await response.clone().text());
      return (await response.json()).run_id;
    }
    async function waitFor(id, predicate) {
      const end = performance.now() + 55_000;
      while (performance.now() < end) {
        const response = await call("/v1/runs/" + id + "/result");
        assert.equal(response.status, 200, await response.clone().text());
        const status = await response.json();
        if (predicate(status)) return status;
        await setTimeout(200);
      }
      const last = await (await call("/v1/runs/" + id)).text();
      throw new Error("Cloudflare fixture timed out: " + last);
    }
    const terminal = (run) => !["QUEUED", "RUNNING"].includes(run.state);
    try {
      worker = await start();
      assert.equal((await worker.fetch("/v1/runs")).status, 401);
      const replays = await Promise.all(
        Array.from({ length: 5 }, () => submit("first", "pass")),
      );
      assert.equal(new Set(replays).size, 1);
      assert.equal(
        (await call("/v1/runs", { idempotency_key: "first", variant: "fail" }))
          .status,
        409,
      );
      const first = await waitFor(replays[0], terminal);
      assert.equal(first.state, "SUCCEEDED", JSON.stringify(first));
      assert.equal(first.jobs.build.cache, "MISS");
      assert.equal(first.jobs.build.artifact.digest.length, 64);
      assert.ok(
        Object.values(first.jobs).every(
          ({ attempts }) => attempts.length === 1,
        ),
      );

      const second = await waitFor(await submit("retry", "retry"), terminal);
      assert.equal(second.state, "SUCCEEDED", JSON.stringify(second));
      assert.equal(second.jobs.build.cache, "HIT");
      assert.deepEqual(
        second.jobs.build.attempts.map(({ failure }) => failure),
        ["INFRASTRUCTURE", undefined],
      );

      const failing = await waitFor(await submit("failed", "fail"), terminal);
      assert.equal(failing.state, "FAILED");
      assert.equal(failing.jobs.unit.attempts[0].failure, "TEST_FAILURE");
      assert.equal(failing.jobs.integration.state, "SUCCEEDED");

      const expired = await waitFor(
        await submit("expired", "expire"),
        terminal,
      );
      assert.equal(expired.state, "SUCCEEDED", JSON.stringify(expired));
      assert.deepEqual(
        expired.jobs.build.attempts.map(({ failure }) => failure),
        ["LEASE_EXPIRED", undefined],
      );

      const slow = await submit("slow", "slow");
      await waitFor(slow, (status) => status.jobs.unit.state === "RUNNING");
      const cancellation = await call("/v1/runs/" + slow + "/cancel", {});
      assert.equal(cancellation.status, 200);
      const cancelled = await waitFor(slow, terminal);
      assert.equal(cancelled.state, "CANCELLED");

      await worker.stop();
      worker = await start();
      assert.deepEqual(await waitFor(replays[0], terminal), first);
      console.log("Cloudflare local fixture verified");
    } finally {
      await worker?.stop();
      await rm(persistTo, { recursive: true, force: true });
    }
  },
);
