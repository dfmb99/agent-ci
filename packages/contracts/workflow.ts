import { z } from "zod";

export const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/);
export const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const path = z
  .string()
  .max(240)
  .regex(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*\/?$/)
  .refine(
    (value) => !value.split("/").some((part) => part === "." || part === ".."),
  );
export const imageDigest = z
  .string()
  .regex(/^[a-z0-9][a-z0-9/._:-]*@sha256:[a-f0-9]{64}$/);
const artifact = z.strictObject({ name, path });

const job = z.strictObject({
  image: z.string().min(1).max(255),
  needs: z.array(name).max(100).default([]),
  commands: z
    .array(
      z
        .string()
        .min(1)
        .max(4096)
        .refine((value) => !value.includes("\0")),
    )
    .min(1)
    .max(32),
  timeoutSeconds: z.number().int().min(1).max(900).default(120),
  resources: z
    .strictObject({
      cpu: z.number().min(0.1).max(2),
      memoryMiB: z.number().int().min(64).max(2048),
    })
    .default({ cpu: 1, memoryMiB: 256 }),
  artifacts: z.array(artifact).max(8).default([]),
  inputs: z
    .array(z.strictObject({ job: name, artifact: name, destination: path }))
    .max(8)
    .default([]),
  reports: z.strictObject({ junit: path }).optional(),
  cache: z
    .strictObject({ path, files: z.array(path).min(1).max(16) })
    .optional(),
});
export const workflow = z
  .strictObject({ version: z.literal(1), name, jobs: z.record(name, job) })
  .refine(
    ({ jobs }) =>
      Object.keys(jobs).length >= 1 && Object.keys(jobs).length <= 100,
    "Expected 1–100 jobs",
  );

export const submission = z.strictObject({
  repository: name,
  commit_sha: sha,
  workflow_path: path,
  idempotency_key: z.string().min(1).max(128).optional(),
});

export type Submission = z.infer<typeof submission>;
export type JobSpec = z.infer<typeof job>;
