import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { InputError } from "../core/workflow.js";

const background = promisify(execFile);

export async function git(
  repo: string,
  args: string[],
  maxBuffer = 65536,
  signal?: AbortSignal,
) {
  const { stdout } = await background(
    "git",
    [
      "--no-replace-objects",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.eol=lf",
      "-C",
      repo,
      ...args,
    ],
    {
      encoding: "buffer",
      maxBuffer,
      timeout: 15_000,
      signal,
      windowsHide: true,
    },
  );
  return stdout;
}

export async function workflowAt(repo: string, sha: string, path: string) {
  try {
    if (
      (await git(repo, ["cat-file", "-t", sha])).toString().trim() !== "commit"
    ) {
      throw new InputError("Revision must be a commit");
    }
    return (await git(repo, ["show", sha + ":" + path])).toString("utf8");
  } catch {
    throw new InputError(
      "Commit or bounded workflow unavailable in the authorized Git mirror",
    );
  }
}
