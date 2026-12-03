export const activeStates = ["LEASED", "RUNNING"];
export const terminalJobs = [
  "SUCCEEDED",
  "FAILED",
  "ERROR",
  "CANCELLED",
  "SKIPPED",
];
export type Outcome = "SUCCEEDED" | "FAILED" | "ERROR" | "CANCELLED";
export type Failure =
  | "TEST_FAILURE"
  | "TIMEOUT"
  | "INFRASTRUCTURE"
  | "LEASE_EXPIRED"
  | "CANCELLED"
  | "RESOURCE_LIMIT";

export function dependencyState(states: string[]) {
  if (
    states.some(
      (state) => terminalJobs.includes(state) && state !== "SUCCEEDED",
    )
  )
    return "SKIPPED";
  if (states.every((state) => state === "SUCCEEDED")) return "READY";
  return "BLOCKED";
}

export function runState(
  states: string[],
  cancelled: boolean,
  started: boolean,
) {
  if (states.some((state) => !terminalJobs.includes(state)))
    return started ? "RUNNING" : "QUEUED";
  if (cancelled) return "CANCELLED";
  if (states.includes("FAILED")) return "FAILED";
  if (
    states.includes("ERROR") ||
    states.includes("SKIPPED") ||
    states.includes("CANCELLED")
  )
    return "ERROR";
  return "SUCCEEDED";
}

export function retryDelayMs(
  number: number,
  limit: number,
  jitter = Math.random(),
) {
  return number < limit
    ? Math.min(20_000, 250 * 2 ** (number - 1)) + Math.floor(jitter * 125)
    : null;
}
