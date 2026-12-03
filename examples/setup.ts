import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { docker } from "../packages/execution/process.js";
import { git } from "../packages/execution/git.js";

export const workflowPath = ".agentci/workflow.yml";

export async function nodeImage() {
  const inspected = await docker([
    "image",
    "inspect",
    "--format",
    "{{index .RepoDigests 0}}",
    process.env.AGENTCI_EXAMPLE_IMAGE ?? "node:22-bookworm-slim",
  ]);
  return inspected.toString().trim();
}

export async function addCommit(
  repo: string,
  workflow: string,
  files: Record<string, string> = {},
) {
  await mkdir(join(repo, ".agentci"), { recursive: true });
  await writeFile(join(repo, workflowPath), workflow);
  for (const [file, content] of Object.entries(files)) {
    await writeFile(join(repo, file), content);
  }
  await git(repo, ["add", "--all"]);
  await git(repo, [
    "-c",
    "user.email=fixture@localhost",
    "-c",
    "user.name=AgentCI fixture",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "Verification fixture",
  ]);
  return (await git(repo, ["rev-parse", "HEAD"])).toString().trim();
}

export async function newRepository(parent: string) {
  await mkdir(parent, { recursive: true });
  const repo = await mkdtemp(join(parent, "repository-"));
  await git(repo, ["init", "-q"]);
  return repo;
}

export async function setup() {
  const local = resolve(".local");
  const marker = join(local, "example.json");
  try {
    return JSON.parse(await readFile(marker, "utf8")) as {
      repository: string;
      workflow: string;
      passing_commit: string;
      failing_commit: string;
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const existing = await readFile(join(local, "policy.json"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (existing !== undefined)
    throw new Error(
      "Existing local policy. Use it or move it before initializing the example.",
    );
  const repo = await newRepository(local);
  const image = await nodeImage();
  const workflow = await readFile(resolve("examples/workflow.yml"), "utf8");
  const bad = await addCommit(repo, workflow, {
    "example.cjs": "module.exports = (a, b) => b === 3 ? a + b - 1 : a + b;\n",
    "checks.mjs": await readFile(resolve("examples/checks.mjs"), "utf8"),
  });
  const good = await addCommit(repo, workflow, {
    "example.cjs": "module.exports = (a, b) => a + b;\n",
  });
  const config = {
    repositories: { demo: { path: repo, workflows: [workflowPath] } },
    images: { "node:22": image },
  };
  await writeFile(join(local, "policy.json"), JSON.stringify(config, null, 2), {
    flag: "wx",
  });
  const userToken = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  try {
    await writeFile(
      resolve(".env"),
      `AGENTCI_USER_TOKEN=${userToken}\nAGENTCI_WORKER_TOKEN=${workerToken}\n`,
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const example = {
    repository: "demo",
    workflow: workflowPath,
    failing_commit: bad,
    passing_commit: good,
  };
  await writeFile(marker, JSON.stringify(example, null, 2), { flag: "wx" });
  return example;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.filename)
) {
  console.log(JSON.stringify(await setup(), null, 2));
}
