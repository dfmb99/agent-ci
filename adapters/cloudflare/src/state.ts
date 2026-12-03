import { dependencyState, runState } from "../../../packages/core/state.js";

export const jobNames = ["build", "unit", "integration"] as const;
export type JobName = (typeof jobNames)[number];
export const variants = ["pass", "fail", "retry", "slow", "expire"] as const;
export type Variant = (typeof variants)[number];
export const product = "agentci-cloudflare-fixture-v1";
export const maxAttempts = 2;
export const leaseMs = 30_000;

type Failure =
  "TEST_FAILURE" | "INFRASTRUCTURE" | "LEASE_EXPIRED" | "CANCELLED";
export type Manifest = { key: string; digest: string };
export type Attempt = {
  id: string;
  ordinal: number;
  expiresAt: number;
  startedAt: number;
  endedAt?: number;
  failure?: Failure;
};
export type Job = {
  state: string;
  attempts: Attempt[];
  outputs?: Manifest;
  cache?: "HIT" | "MISS";
  readyAt: number;
};
export type CloudRun = {
  id: string;
  variant: Variant;
  state: string;
  cancelled: boolean;
  started: boolean;
  jobs: Record<JobName, Job>;
};

export function newRun(id: string, variant: Variant): CloudRun {
  const job = (state: string): Job => ({
    state,
    attempts: [],
    readyAt: Date.now(),
  });
  return {
    id,
    variant,
    state: "QUEUED",
    cancelled: false,
    started: false,
    jobs: {
      build: job("READY"),
      unit: job("BLOCKED"),
      integration: job("BLOCKED"),
    },
  };
}

export function refresh(run: CloudRun) {
  if (!run.cancelled) {
    for (const name of ["unit", "integration"] as const) {
      const job = run.jobs[name];
      if (job.state === "BLOCKED")
        job.state = dependencyState([run.jobs.build.state]);
    }
  }
  run.state = runState(
    jobNames.map((name) => run.jobs[name].state),
    run.cancelled,
    run.started,
  );
}

export function settle(job: Job, attempt: Attempt, failure?: Failure) {
  attempt.endedAt = Date.now();
  attempt.failure = failure;
  if (!failure) job.state = "SUCCEEDED";
  else if (failure === "CANCELLED") job.state = "CANCELLED";
  else if (failure === "TEST_FAILURE") job.state = "FAILED";
  else if (attempt.ordinal === maxAttempts) job.state = "ERROR";
  else {
    job.readyAt = Date.now() + 200 * 2 ** (attempt.ordinal - 1);
    job.state = "READY";
  }
}

export async function checksum(value: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
