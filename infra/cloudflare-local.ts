import { randomUUID } from "node:crypto";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { docker } from "../packages/execution/process.js";

const tempRoot = await realpath(tmpdir());
const source = await mkdtemp(join(tempRoot, "agentci-cloud-harness-"));
const name = "agentci-cloud-test-" + randomUUID();
const tag = "agentci-cloud-harness:local";
const harness = resolve("adapters/cloudflare/test");
const excluded = new Set(["node_modules", ".wrangler", ".env", ".dev.vars"]);
const output = {
  timeoutMs: 300_000,
  onOutput: (stream: "stdout" | "stderr", chunk: Buffer) => {
    process[stream].write(chunk);
  },
};
try {
  for (const path of [
    "apps",
    "packages",
    "adapters/cloudflare",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
  ]) {
    await cp(path, join(source, path), {
      recursive: true,
      filter: (candidate) =>
        !excluded.has(basename(candidate)) &&
        !basename(candidate).startsWith(".dev.vars.") &&
        !basename(candidate).startsWith(".env."),
    });
  }
  await docker(
    ["build", "-t", tag, "-f", join(harness, "Dockerfile.harness"), harness],
    output,
  );
  await docker(
    [
      "run",
      "--rm",
      "--name",
      name,
      "--network",
      "host",
      "--mount",
      "type=bind,source=" + source + ",target=/source,readonly",
      "--mount",
      "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
      tag,
    ],
    output,
  );
} finally {
  await docker(["rm", "-f", name], { timeoutMs: 5000 }).catch(() => undefined);
  const target = await realpath(source);
  if (
    dirname(target) === tempRoot &&
    basename(target).startsWith("agentci-cloud-harness-")
  ) {
    await rm(target, { recursive: true, force: true });
  }
}
