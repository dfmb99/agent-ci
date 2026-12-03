import { setTimeout } from "node:timers/promises";
import { ApiError, client } from "../../packages/contracts/client.js";
import type {
  AttemptIdentity,
  Claim,
  WorkerIdentity,
} from "../../packages/contracts/worker.js";
import type { Policy } from "../../packages/core/config.js";
import {
  DockerExecution,
  reapExpiredContainers,
} from "../../packages/execution/docker.js";
import { span } from "../../packages/telemetry/tracing.js";

const sleep = (ms: number, signal: AbortSignal) =>
  setTimeout(ms, undefined, { signal }).catch(() => undefined);
const definitive = (error: unknown) =>
  error instanceof ApiError && error.status >= 400 && error.status < 500;

export async function runWorker(
  policy: Policy,
  workerToken: string,
  slots: number,
  stop: AbortSignal,
) {
  const call = client(workerToken);
  const runner = new DockerExecution();
  let identity: WorkerIdentity | undefined;
  while (!identity && !stop.aborted) {
    try {
      identity = await call<WorkerIdentity>(
        "/v1/workers/register",
        { slots, cpu: 2, memoryMiB: 2048 },
        stop,
      );
    } catch (error) {
      if (definitive(error)) throw error;
      await sleep(500, stop);
    }
  }
  if (!identity) return;
  const worker = identity;
  let draining: Promise<unknown> | undefined;
  const drain = () => {
    draining ??= call("/v1/workers/drain", worker).catch(() => undefined);
  };
  stop.addEventListener("abort", drain, { once: true });
  if (stop.aborted) drain();
  async function execute(claim: Claim, claimStarted: number) {
    const fence: AttemptIdentity = { ...worker, leaseToken: claim.leaseToken };
    const prefix = "/v1/attempts/" + claim.attemptId;
    const abort = new AbortController();
    const done = new AbortController();
    let deadline = claimStarted + claim.leaseMs;
    let watchdog: ReturnType<typeof globalThis.setTimeout>;
    function resetWatchdog() {
      clearTimeout(watchdog);
      watchdog = globalThis.setTimeout(
        () => abort.abort(),
        Math.max(0, deadline - performance.now()),
      );
    }
    async function renew() {
      const started = performance.now();
      try {
        const result = await call<{ cancel: boolean; leaseMs: number }>(
          prefix + "/heartbeat",
          fence,
          AbortSignal.any([done.signal, abort.signal]),
        );
        if (result.cancel) {
          abort.abort();
          return;
        }
        deadline = started + result.leaseMs;
        resetWatchdog();
      } catch (error) {
        if (definitive(error)) abort.abort();
        else throw error;
      }
    }
    async function heartbeat() {
      while (!done.signal.aborted && !abort.signal.aborted) {
        await sleep(
          Math.min(10_000, Math.floor(claim.leaseMs / 4)),
          done.signal,
        );
        if (!done.signal.aborted && !abort.signal.aborted)
          await renew().catch(() => undefined);
      }
    }
    resetWatchdog();
    await renew().catch(() => undefined);
    const pulse = heartbeat();
    try {
      const repo = Object.hasOwn(policy.repositories, claim.repository)
        ? policy.repositories[claim.repository]
        : null;
      const result =
        repo && !abort.signal.aborted
          ? await runner.execute(
              claim,
              repo.path,
              [workerToken, worker.workerToken, claim.leaseToken],
              abort.signal,
              {
                input: (id, signal) =>
                  call(prefix + "/inputs/" + id, fence, signal),
                cache: (key, signal) =>
                  call(prefix + "/cache/" + key, fence, signal),
              },
            )
          : {
              outcome: abort.signal.aborted
                ? { state: "CANCELLED", failure: "CANCELLED" }
                : { state: "ERROR", failure: "INFRASTRUCTURE" },
              logs: [],
            };
      if (!result) return;
      const uploadDeadline = performance.now() + Math.min(claim.leaseMs, 15000);
      while (performance.now() < Math.min(deadline, uploadDeadline)) {
        try {
          await call(
            prefix + "/complete",
            { ...result, identity: fence },
            AbortSignal.timeout(
              Math.max(
                1,
                Math.ceil(
                  Math.min(deadline, uploadDeadline) - performance.now(),
                ),
              ),
            ),
          );
          break;
        } catch (error) {
          if (definitive(error)) break;
          await sleep(125, done.signal);
        }
      }
    } finally {
      clearTimeout(watchdog!);
      done.abort();
      await pulse;
      clearTimeout(watchdog!);
    }
  }
  async function slot() {
    let delay = 40;
    while (!stop.aborted) {
      const start = performance.now();
      try {
        const { claim } = await call<{ claim: Claim | null }>(
          "/v1/workers/claim",
          worker,
        );
        if (claim) {
          await span("agentci.execute", () => execute(claim, start));
          delay = 40;
          continue;
        }
      } catch (error) {
        if (definitive(error)) throw error;
      }
      await sleep(delay + Math.floor(Math.random() * 60), stop);
      delay = Math.min(350, delay * 2);
    }
  }
  async function janitor() {
    while (!stop.aborted) {
      await reapExpiredContainers().catch(() => undefined);
      await sleep(5000, stop);
    }
  }
  await Promise.all([...Array.from({ length: slots }, slot), janitor()]);
  await draining;
}
