import type { Claim } from "../contracts/worker.js";
import { canonical, sha256 } from "../core/workflow.js";
import { git } from "./git.js";

export async function cacheKey(
  claim: Claim,
  repo: string,
  platform: string,
  signal?: AbortSignal,
) {
  if (!claim.spec.cache) return undefined;
  const inputs = [];
  for (const path of [...new Set(claim.spec.cache.files)].sort()) {
    const table = (
      await git(repo, ["ls-tree", claim.commitSha, "--", path], 65536, signal)
    )
      .toString()
      .trim();
    if (
      !/^100(?:644|755) blob [a-f0-9]{40,64}\t/.test(table) ||
      table.split("\n").length !== 1
    )
      return undefined;
    const bytes = await git(
      repo,
      ["show", claim.commitSha + ":" + path],
      1024 * 1024,
      signal,
    );
    inputs.push([path, sha256(bytes)]);
  }
  return sha256(
    canonical({
      version: 1,
      repository: claim.repository,
      platform,
      image: claim.spec.image,
      path: claim.spec.cache.path,
      commands: claim.spec.commands,
      input: inputs,
      env: { HOME: "/tmp" },
    }),
  );
}
