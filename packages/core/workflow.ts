import { createHash } from "node:crypto";
import { parseDocument, visit } from "yaml";
import { imageDigest, workflow } from "../contracts/workflow.js";

export function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

export class InputError extends Error {}

export function parseWorkflow(source: string, images: Record<string, string>) {
  if (Buffer.byteLength(source) > 65536)
    throw new InputError("Workflow exceeds 64 KiB");
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length)
    throw new InputError("Invalid YAML");
  visit(doc, {
    Alias() {
      throw new InputError("YAML aliases are disabled");
    },
  });
  const result = workflow.safeParse(doc.toJS({ maxAliasCount: 0 }));
  if (!result.success)
    throw new InputError(
      result.error.issues
        .map((issue) => issue.path.join(".") + " " + issue.message)
        .join("; "),
    );
  const parsed = result.data;
  const jobs = new Map(Object.entries(parsed.jobs));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visitJob(id: string) {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new InputError("Dependency cycle at " + id);
    const job = jobs.get(id);
    if (!job) throw new InputError("Unknown dependency " + id);
    visiting.add(id);
    if (new Set(job.needs).size !== job.needs.length)
      throw new InputError("Repeated dependency in " + id);
    for (const dep of job.needs) visitJob(dep);
    visiting.delete(id);
    visited.add(id);
  }
  const normalized = [...jobs].map(([id, job]) => {
    visitJob(id);
    const immutable = Object.hasOwn(images, job.image)
      ? imageDigest.safeParse(images[job.image])
      : undefined;
    if (!immutable?.success) throw new InputError("Unapproved image in " + id);
    if (
      new Set(job.artifacts.map((item) => item.name)).size !==
      job.artifacts.length
    ) {
      throw new InputError("Duplicate artifact name in " + id);
    }
    const writablePaths = [
      ...job.inputs.map((input) => input.destination),
      ...(job.cache ? [job.cache.path] : []),
    ].map((item) => item.replace(/\/$/, ""));
    if (
      writablePaths.some((left, index) =>
        writablePaths
          .slice(index + 1)
          .some(
            (right) =>
              left === right ||
              left.startsWith(right + "/") ||
              right.startsWith(left + "/"),
          ),
      )
    )
      throw new InputError("Overlapping transfer paths in " + id);
    for (const input of job.inputs) {
      if (
        !job.needs.includes(input.job) ||
        !jobs
          .get(input.job)
          ?.artifacts.some((item) => item.name === input.artifact)
      ) {
        throw new InputError(
          "Input must name an artifact from a direct dependency in " + id,
        );
      }
    }
    return [
      id,
      { ...job, needs: [...job.needs].sort(), image: immutable.data },
    ] as const;
  });
  const resolved = Object.fromEntries(normalized);
  return {
    jobs: resolved,
    digest: sha256(canonical({ ...parsed, jobs: resolved })),
  };
}
