import { maxObjectBytes } from "../contracts/worker.js";
import {
  normalizeArchive,
  OutputError,
  validatePayload,
  writeArchive,
} from "./archive.js";
import { docker, processCommand } from "./process.js";

const safePrefixes = [
  "set -efu",
  "relative=$1",
  "set -f",
  "IFS=/; set -- $relative; unset IFS",
  "prefix=/work",
  'for segment do prefix=$prefix/$segment; test ! -L "$prefix" || exit 78; done',
].join("\n");

async function transferCommand(
  container: string,
  script: string,
  args: string[],
  signal: AbortSignal,
  input?: Buffer,
) {
  const result = await processCommand(
    "docker",
    [
      "exec",
      ...(input ? ["-i"] : []),
      container,
      "/bin/sh",
      "-c",
      script,
      "agentci",
      ...args,
    ],
    { input, signal, maxBytes: maxObjectBytes, timeoutMs: 5000 },
  ).catch((error: Error) => {
    if (error.message.includes("output exceeds limit"))
      throw new OutputError("Output exceeds archive limit");
    throw error;
  });
  if (result.code === 78)
    throw new OutputError("Unsafe output or destination path");
  if (result.code === 79) return undefined;
  if (result.code !== 0) throw new Error("Docker transfer failed");
  return result.stdout;
}

export async function collect(
  container: string,
  path: string,
  signal: AbortSignal,
) {
  const clean = path.replace(/\/$/, "");
  const index = clean.lastIndexOf("/");
  const parent = index < 0 ? "/work" : "/work/" + clean.slice(0, index);
  const base = clean.slice(index + 1);
  const script =
    safePrefixes +
    '\n[ -e "$prefix" ] || exit 79\n[ -f "$prefix" ] || [ -d "$prefix" ] || exit 78\nexec tar -C "' +
    parent +
    '" -cf - -- "' +
    base +
    '"';
  const tar = await transferCommand(container, script, [clean], signal);
  return tar ? normalizeArchive(tar, base) : undefined;
}

export async function install(
  container: string,
  path: string,
  tar: Buffer,
  signal: AbortSignal,
) {
  const entries = await validatePayload(tar);
  const clean = path.replace(/\/$/, "");
  const index = clean.lastIndexOf("/");
  const base = clean.slice(index + 1);
  const parent = index < 0 ? "/work" : "/work/" + clean.slice(0, index);
  const archive = await writeArchive(
    entries.map((entry) => ({ ...entry, name: base + entry.name.slice(7) })),
  );
  const script =
    safePrefixes +
    '\n[ ! -e "$prefix" ] || exit 78\nmkdir -p -- "' +
    parent +
    '" && exec tar -C "' +
    parent +
    '" -x --keep-old-files --no-same-owner --no-same-permissions';
  await transferCommand(container, script, [clean], signal, archive);
}

export async function platformFor(image: string, signal: AbortSignal) {
  return (
    await docker(
      ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image],
      { signal },
    )
  )
    .toString()
    .trim();
}
