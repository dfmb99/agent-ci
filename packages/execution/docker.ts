import { git } from "./git.js";
import { captureLogs } from "./logs.js";
import { docker, processCommand } from "./process.js";
import type { Claim, Completion } from "../contracts/worker.js";
import { maxObjectBytes } from "../contracts/worker.js";
import { sha256 } from "../core/workflow.js";
import { OutputError, validatePayload } from "./archive.js";
import { parseJunit } from "./junit.js";
import { cacheKey } from "./cache.js";
import { collect, install, platformFor } from "./transfers.js";

type Download = { data: string; digest: string };
export interface Transfers {
  input(id: string, signal: AbortSignal): Promise<Download>;
  cache(
    key: string,
    signal: AbortSignal,
  ): Promise<
    ({ result: "HIT" } & Download) | { result: "MISS" | "UNAVAILABLE" }
  >;
}

function verified(download: Download) {
  const data = Buffer.from(download.data, "base64");
  if (
    !data.length ||
    data.length > maxObjectBytes ||
    sha256(data) !== download.digest
  ) {
    throw new OutputError("Download checksum or size mismatch");
  }
  return data;
}

export type ExecutionResult = Omit<Completion, "identity">;
export interface ExecutionBackend {
  execute(
    claim: Claim,
    repo: string,
    secrets: string[],
    signal: AbortSignal,
    transfers: Transfers,
  ): Promise<ExecutionResult | null>;
}

export class DockerExecution implements ExecutionBackend {
  async execute(
    claim: Claim,
    repo: string,
    secrets: string[],
    signal: AbortSignal,
    transfers: Transfers,
  ): Promise<ExecutionResult | null> {
    const name = "agentci-" + claim.attemptId;
    const { spec } = claim;
    const logs = captureLogs(secrets);
    const timeout = AbortSignal.timeout(spec.timeoutSeconds * 1000);
    const stop = AbortSignal.any([signal, timeout]);
    const options = { signal: stop };
    let result: ExecutionResult;
    try {
      const archive = await git(
        repo,
        ["archive", "--format=tar", claim.commitSha],
        16 * 1024 * 1024,
        stop,
      );
      const memory = spec.resources.memoryMiB + "m";
      await docker(
        [
          "create",
          "--name",
          name,
          "--label",
          "org.agentci.attempt=" + claim.attemptId,
          "--label",
          "org.agentci.deadline=" +
            (Date.now() + (spec.timeoutSeconds + 15) * 1000),
          "--pull",
          "never",
          "--init",
          "--read-only",
          "--network",
          "none",
          "--user",
          "1000:1000",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--cpus",
          String(spec.resources.cpu),
          "--memory",
          memory,
          "--memory-swap",
          memory,
          "--pids-limit",
          "128",
          "--log-driver",
          "none",
          "--tmpfs",
          "/work:rw,nosuid,nodev,mode=1777,size=64m",
          "--tmpfs",
          "/tmp:rw,nosuid,nodev,mode=1777,size=32m",
          "--shm-size",
          "8m",
          "--workdir",
          "/work",
          "--env",
          "HOME=/tmp",
          "--entrypoint",
          "/bin/sleep",
          spec.image,
          String(spec.timeoutSeconds + 3),
        ],
        options,
      );
      await docker(["start", name], options);
      await docker(
        [
          "exec",
          "-i",
          name,
          "tar",
          "-x",
          "--no-same-owner",
          "--no-same-permissions",
        ],
        { ...options, input: archive },
      );
      if (claim.inputs.length !== spec.inputs.length)
        throw new Error("Declared dependency artifact unavailable");
      for (const input of claim.inputs) {
        const download = await transfers.input(input.artifact.id, stop);
        if (download.digest !== input.artifact.digest)
          throw new Error("Artifact manifest changed");
        await install(name, input.destination, verified(download), stop);
      }
      const key = spec.cache
        ? await cacheKey(
            claim,
            repo,
            await platformFor(spec.image, stop),
            stop,
          ).catch(() => undefined)
        : undefined;
      let cache: Completion["cache"];
      if (key && spec.cache) {
        const restore = await transfers
          .cache(key, stop)
          .catch(() => ({ result: "UNAVAILABLE" as const }));
        cache = { key, result: restore.result };
        if (restore.result === "HIT") {
          let data: Buffer | undefined;
          try {
            data = verified(restore);
          } catch {
            cache.result = "UNAVAILABLE";
          }
          if (data) await install(name, spec.cache.path, data, stop);
        }
      }
      await docker(
        [
          "exec",
          "-i",
          name,
          "/bin/sh",
          "-c",
          "umask 077; cat > /tmp/agentci-script",
        ],
        { ...options, input: spec.commands.join("\n") + "\n" },
      );
      const execution = await processCommand(
        "docker",
        ["exec", name, "/bin/sh", "-e", "/tmp/agentci-script"],
        { ...options, onOutput: logs.add },
      );
      const running = (
        await docker(
          ["inspect", "--format", "{{.State.Running}}", name],
          options,
        )
      )
        .toString()
        .trim();
      if (running !== "true" || execution.code === 125)
        throw new Error("Execution transport unavailable");
      let outcome: ExecutionResult["outcome"] =
        execution.code === 0
          ? { state: "SUCCEEDED", exitCode: 0 }
          : {
              state: "FAILED",
              exitCode: execution.code,
              failure:
                execution.code === 137 ? "RESOURCE_LIMIT" : "TEST_FAILURE",
            };
      let report: Completion["report"];
      if (spec.reports) {
        const junit = await collect(name, spec.reports.junit, stop);
        const root = junit
          ? (await validatePayload(junit)).find(
              ({ name }) => name === "payload",
            )
          : undefined;
        if (root?.type === "file") report = parseJunit(root.data);
        else if (outcome.state === "SUCCEEDED")
          throw new OutputError("Declared JUnit file is missing");
      }
      if (report?.failed && outcome.state === "SUCCEEDED")
        outcome = { state: "FAILED", exitCode: 0, failure: "TEST_FAILURE" };
      const artifacts: NonNullable<Completion["artifacts"]> = [];
      let total = 0;
      for (const artifact of spec.artifacts) {
        const data = await collect(name, artifact.path, stop);
        if (!data) {
          if (outcome.state === "SUCCEEDED")
            throw new OutputError("Declared artifact is missing");
          continue;
        }
        total += data.length;
        if (total > 4 * 1024 * 1024)
          throw new OutputError("Artifacts exceed attempt budget");
        artifacts.push({ name: artifact.name, data: data.toString("base64") });
      }
      if (
        outcome.state === "SUCCEEDED" &&
        cache &&
        cache.result !== "HIT" &&
        spec.cache
      ) {
        const data = await collect(name, spec.cache.path, stop).catch(
          () => undefined,
        );
        if (data && total + data.length <= 4 * 1024 * 1024)
          cache.data = data.toString("base64");
      }
      if (stop.aborted) throw stop.reason;
      result = { outcome, logs: logs.finish(), artifacts, cache, report };
    } catch (error) {
      const outcome: ExecutionResult["outcome"] = signal.aborted
        ? { state: "CANCELLED", failure: "CANCELLED" }
        : timeout.aborted
          ? { state: "FAILED", exitCode: 124, failure: "TIMEOUT" }
          : error instanceof OutputError
            ? { state: "FAILED", exitCode: 1, failure: "OUTPUT_INVALID" }
            : { state: "ERROR", failure: "INFRASTRUCTURE" };
      result = {
        outcome,
        logs: [
          ...logs.finish().slice(0, 1023),
          {
            at: new Date().toISOString(),
            stream: "system",
            text: "Execution ended: " + outcome.failure,
          },
        ],
      };
    }
    try {
      await docker(["rm", "-f", name], { timeoutMs: 5_000 });
    } catch {
      try {
        const remaining = await docker(
          ["ps", "-aq", "--filter", "name=^/" + name + "$"],
          { timeoutMs: 3000 },
        );
        if (remaining.toString().trim()) return null;
      } catch {
        // Let reconciliation fence the attempt when the daemon cannot confirm cleanup.
        return null;
      }
    }
    return result;
  }
}

export async function reapExpiredContainers() {
  const rows = await docker([
    "ps",
    "-a",
    "--filter",
    "label=org.agentci.deadline",
    "--format",
    '{{.Names}} {{.Label "org.agentci.deadline"}}',
  ]);
  for (const row of rows.toString().trim().split(/\r?\n/)) {
    const [name, deadline] = row.split(" ");
    if (
      /^agentci-[a-f0-9-]{36}$/.test(name) &&
      /^\d+$/.test(deadline) &&
      Number(deadline) <= Date.now()
    ) {
      await docker(["rm", "-f", name], { timeoutMs: 5000 }).catch(
        () => undefined,
      );
    }
  }
}
