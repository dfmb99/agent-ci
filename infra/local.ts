import { docker } from "../packages/execution/process.js";
import { setup } from "../examples/setup.js";

await docker(
  [
    "compose",
    "-p",
    "agentci-local",
    "-f",
    "infra/compose.yml",
    "up",
    "-d",
    "--wait",
  ],
  { timeoutMs: 180_000 },
);
await docker(
  ["pull", process.env.AGENTCI_EXAMPLE_IMAGE ?? "node:22-bookworm-slim"],
  { timeoutMs: 180_000 },
);
const example = await setup();
console.log(JSON.stringify(example, null, 2));
