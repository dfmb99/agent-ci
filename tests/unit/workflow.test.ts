import { expect, test } from "vitest";
import { parseWorkflow } from "../../packages/core/workflow.js";
import {
  dependencyState,
  retryDelayMs,
  runState,
} from "../../packages/core/state.js";

const images = { node: "node@sha256:" + "a".repeat(64) };
const build = "  build: {image: node, commands: [true-test]}";
const prefix = "version: 1\nname: qa\njobs:\n";
test("validates images, ordering and normalized digest", () => {
  const unit = "  unit: {image: node, commands: [test-unit], needs: [build]}";
  const parsed = parseWorkflow(prefix + build + "\n" + unit, images);
  expect(parsed.jobs.build.image).toBe(images.node);
  expect(parsed.digest).toBe(
    parseWorkflow(prefix + unit + "\n" + build, images).digest,
  );
});
test.each([
  build + "\n" + build,
  "  build: {image: rogue, commands: [x]}",
  "  build: {image: node, commands: [x], extra: true}",
  "  build: {image: node, commands: [x], needs: [missing]}",
  "  build: {image: node, commands: [x], needs: [build]}",
  "  build: &a {image: node, commands: [x]}\n  unit: *a",
  "  build: {image: node, commands: [x], artifacts: [{name: out, path: a/../b}]}",
  "  build: {image: node, commands: [x], inputs: [{job: build, artifact: out, destination: a}]}",
])("rejects invalid workflows (%s)", (jobs) =>
  expect(() => parseWorkflow(prefix + jobs, images)).toThrow(),
);
test("dependencies and outcomes preserve failures and wait for cancellation", () => {
  expect(dependencyState(["SUCCEEDED", "FAILED"])).toBe("SKIPPED");
  expect(dependencyState(["SUCCEEDED", "LEASED"])).toBe("BLOCKED");
  expect(dependencyState(["SUCCEEDED"])).toBe("READY");
  expect(runState(["FAILED", "SUCCEEDED"], false, true)).toBe("FAILED");
  expect(runState(["CANCELLED", "LEASED"], true, true)).toBe("RUNNING");
  expect(runState(["CANCELLED", "SUCCEEDED"], true, true)).toBe("CANCELLED");
  expect(retryDelayMs(2, 3, 0)).toBe(500);
  expect(retryDelayMs(3, 3, 0)).toBeNull();
});
