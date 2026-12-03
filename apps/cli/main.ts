import { parseArgs } from "node:util";
import { writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { client } from "../../packages/contracts/client.js";
import { requireEnv } from "../../packages/core/config.js";
import { sha256 } from "../../packages/core/workflow.js";
import { maxObjectBytes } from "../../packages/contracts/worker.js";

const [command, ...args] = process.argv.slice(2);
const help =
  "Usage: agentci submit <repo> <sha> <workflow> [--key <id>] [--wait] | status|result|jobs|cancel <run-id> | logs <job-id> [--offset <n>] | artifact <id> <file>";
try {
  if (!command || command === "--help") console.log(help);
  else {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        key: { type: "string" },
        wait: { type: "boolean" },
        offset: { type: "string" },
        attempt: { type: "string" },
        limit: { type: "string" },
      },
    });
    const token = requireEnv("AGENTCI_USER_TOKEN");
    const call = client(token);
    const arg = positionals[0] && encodeURIComponent(positionals[0]);
    let result: unknown;
    if (command === "submit" && positionals.length === 3) {
      const accepted = await call<{ run_id: string }>("/v1/runs", {
        repository: positionals[0],
        commit_sha: positionals[1],
        workflow_path: positionals[2],
        idempotency_key: values.key,
      });
      result = accepted;
      if (values.wait) {
        const end = performance.now() + 15 * 60_000;
        for (;;) {
          const status = await call<{
            state: string;
            completed_at: string | null;
          }>("/v1/runs/" + accepted.run_id + "/result");
          if (status.completed_at) {
            result = status;
            process.exitCode = status.state === "SUCCEEDED" ? 0 : 1;
            break;
          }
          if (performance.now() >= end)
            throw new Error(
              "Polling deadline expired for run " + accepted.run_id,
            );
          await setTimeout(400);
        }
      }
    } else if (command === "status" && arg && positionals.length === 1)
      result = await call("/v1/runs/" + arg);
    else if (
      ["result", "jobs", "cancel"].includes(command) &&
      arg &&
      positionals.length === 1
    ) {
      result = await call(
        "/v1/runs/" + arg + "/" + command,
        command === "cancel" ? {} : undefined,
      );
    } else if (command === "logs" && arg && positionals.length === 1) {
      const query = new URLSearchParams({
        offset: values.offset ?? "0",
        limit: values.limit ?? "50",
      });
      if (values.attempt) query.set("attempt", values.attempt);
      result = await call("/v1/jobs/" + arg + "/logs?" + query);
    } else if (command === "artifact" && arg && positionals.length === 2) {
      const uri = new URL(
        "/v1/artifacts/" + arg,
        process.env.AGENTCI_URL ?? "http://127.0.0.1:8787",
      );
      const response = await fetch(uri, {
        headers: { authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok)
        throw new Error("Artifact download returned HTTP " + response.status);
      const contentLength = Number(response.headers.get("content-length"));
      if (
        !Number.isInteger(contentLength) ||
        contentLength < 1 ||
        contentLength > maxObjectBytes
      ) {
        await response.body?.cancel();
        throw new Error("Invalid artifact length");
      }
      const data = Buffer.from(await response.arrayBuffer());
      const digest = sha256(data);
      if (
        data.length !== contentLength ||
        digest !== response.headers.get("x-content-sha256")
      )
        throw new Error("Artifact integrity check failed");
      await writeFile(positionals[1], data, { flag: "wx" });
      result = { file: positionals[1], bytes: data.length, digest };
    } else throw new Error(help);
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "AgentCI request failed",
  );
  process.exitCode = 2;
}
