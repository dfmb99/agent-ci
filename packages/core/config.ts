import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { imageDigest, name, path } from "../contracts/workflow.js";

const repository = z.strictObject({
  path: z.string().min(1),
  workflows: z.array(path).min(1),
  github: z
    .strictObject({
      fullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      ref: z.string().startsWith("refs/heads/"),
    })
    .optional(),
});
const policy = z.strictObject({
  repositories: z.record(name, repository),
  images: z.record(z.string().min(1), imageDigest),
  maxRuns: z.number().int().min(1).max(500).default(32),
  maxJobs: z.number().int().min(1).max(128).default(16),
  maxAttempts: z.number().int().min(1).max(5).default(3),
  leaseMs: z.number().int().min(1500).max(120_000).default(45_000),
  reconcileMs: z.number().int().min(100).max(10_000).default(1000),
  logDays: z.number().int().min(1).max(365).default(7),
  artifactDays: z.number().int().min(1).max(365).default(14),
  cacheDays: z.number().int().min(1).max(365).default(30),
});
export type Policy = z.infer<typeof policy>;
export async function loadPolicy(
  file = process.env.AGENTCI_POLICY ?? ".local/policy.json",
) {
  const result = policy.parse(JSON.parse(await readFile(file, "utf8")));
  for (const repo of Object.values(result.repositories))
    repo.path = resolve(repo.path);
  return result;
}

export function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing configuration " + name);
  return value;
}

export function serverTokens() {
  const user = requireEnv("AGENTCI_USER_TOKEN");
  const worker = requireEnv("AGENTCI_WORKER_TOKEN");
  if (user === worker || Math.min(user.length, worker.length) < 24) {
    throw new Error(
      "Configure distinct user and worker tokens of at least 24 characters",
    );
  }
  return { user, worker };
}
