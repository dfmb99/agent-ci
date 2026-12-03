import { z } from "zod";
import { digest, name } from "./workflow.js";
import type { JobSpec } from "./workflow.js";

export const id = z.uuid();
export const fence = z.string().regex(/^[a-f0-9]{64}$/);
export const registration = z.strictObject({
  slots: z.number().int().min(1).max(32),
  cpu: z.number().min(0.1).max(2),
  memoryMiB: z.number().int().min(64).max(2048),
});
export const workerIdentity = z.strictObject({
  workerId: id,
  workerToken: fence,
});
export const attemptIdentity = workerIdentity.extend({ leaseToken: fence });
export const logRecord = z.strictObject({
  at: z.iso.datetime(),
  stream: z.enum(["stdout", "stderr", "system"]),
  text: z.string().max(4096),
});
export const testReport = z
  .strictObject({
    tests: z.number().int().min(0).max(10_000),
    failures: z
      .array(
        z.strictObject({
          name: z.string().max(512),
          detail: z.string().max(2048),
        }),
      )
      .max(50),
    failed: z.number().int().min(0).max(10_000),
  })
  .refine(
    (report) =>
      report.failed <= report.tests && report.failures.length <= report.failed,
  );
export const maxObjectBytes = 2 * 1024 * 1024;
const encodedObject = z
  .base64()
  .min(4)
  .max(4 * Math.ceil(maxObjectBytes / 3));

const outcomes = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("SUCCEEDED"), exitCode: z.literal(0) }),
  z.strictObject({
    state: z.literal("FAILED"),
    exitCode: z.number().int().min(0).max(255),
    failure: z.enum([
      "TEST_FAILURE",
      "TIMEOUT",
      "RESOURCE_LIMIT",
      "OUTPUT_INVALID",
    ]),
  }),
  z.strictObject({
    state: z.literal("ERROR"),
    failure: z.literal("INFRASTRUCTURE"),
  }),
  z.strictObject({
    state: z.literal("CANCELLED"),
    failure: z.literal("CANCELLED"),
  }),
]);

export const completion = z.strictObject({
  identity: attemptIdentity,
  outcome: outcomes,
  logs: z.array(logRecord).max(1024),
  report: testReport.optional(),
  artifacts: z
    .array(z.strictObject({ name, data: encodedObject }))
    .max(8)
    .optional(),
  cache: z
    .strictObject({
      key: digest,
      data: encodedObject.optional(),
      result: z.enum(["HIT", "MISS", "UNAVAILABLE"]),
    })
    .optional(),
});

export type WorkerIdentity = z.infer<typeof workerIdentity>;
export type AttemptIdentity = z.infer<typeof attemptIdentity>;
export type Completion = z.infer<typeof completion>;
export type LogRecord = z.infer<typeof logRecord>;
export type ArtifactRef = {
  id: string;
  name: string;
  digest: string;
  bytes: number;
};
export type Claim = {
  attemptId: string;
  leaseToken: string;
  leaseMs: number;
  number: number;
  jobId: string;
  runId: string;
  repository: string;
  commitSha: string;
  spec: JobSpec;
  inputs: { artifact: ArtifactRef; destination: string }[];
};
