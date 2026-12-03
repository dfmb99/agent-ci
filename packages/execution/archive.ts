import { extract, pack } from "tar-stream";
import { maxObjectBytes } from "../contracts/worker.js";

type Entry = {
  name: string;
  type: "file" | "directory";
  mode: number;
  data: Buffer;
};
export class OutputError extends Error {}

function safeName(value: string) {
  const clean = value.replace(/\/$/, "");
  if (
    clean.length > 512 ||
    clean
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          /[\\\0-\x1f\x7f]/.test(part),
      )
  ) {
    throw new OutputError("Unsafe archive entry");
  }
  return clean;
}

export async function readArchive(tar: Buffer) {
  if (!tar.length || tar.length > maxObjectBytes)
    throw new OutputError("Archive size exceeds limit");
  const parser = extract();
  const entries = new Map<string, Entry>();
  parser.end(tar);
  for await (const stream of parser) {
    const { name, type, mode, size } = stream.header;
    const clean = safeName(name);
    if (
      (type !== "file" && type !== "directory") ||
      entries.has(clean) ||
      entries.size >= 1024 ||
      (size ?? 0) > maxObjectBytes ||
      (type === "directory" && size !== 0)
    )
      throw new OutputError("Unsupported archive entry");
    const data: Buffer[] = [];
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk))
        throw new OutputError("Invalid archive stream");
      data.push(chunk);
    }
    entries.set(clean, {
      name: clean,
      type,
      mode: (mode ?? 0o644) & 0o755,
      data: Buffer.concat(data),
    });
  }
  for (const entry of entries.values()) {
    const parts = entry.name.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (entries.get(parts.slice(0, i).join("/"))?.type !== "directory")
        throw new OutputError("Missing archive directory");
    }
  }
  if (!entries.size) throw new OutputError("Archive is empty");
  return [...entries.values()];
}

export async function writeArchive(entries: Entry[]) {
  const writer = pack();
  const read = async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of writer) {
      if (!Buffer.isBuffer(chunk))
        throw new OutputError("Invalid archive stream");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  const collected = read();
  for (const { data, ...header } of entries)
    writer.entry({ ...header, mtime: new Date(0) }, data);
  writer.finalize();
  const tar = await collected;
  if (tar.length > maxObjectBytes)
    throw new OutputError("Archive size exceeds limit");
  return tar;
}

export async function normalizeArchive(tar: Buffer, root: string) {
  const entries = await readArchive(tar);
  if (!entries.some((entry) => entry.name === root))
    throw new OutputError("Missing archive root");
  return writeArchive(
    entries.map((entry) => {
      if (entry.name !== root && !entry.name.startsWith(root + "/"))
        throw new OutputError("Archive escaped declared path");
      return { ...entry, name: "payload" + entry.name.slice(root.length) };
    }),
  );
}

export async function validatePayload(tar: Buffer) {
  const entries = await readArchive(tar);
  if (
    !entries.some((entry) => entry.name === "payload") ||
    entries.some(
      ({ name }) => name !== "payload" && !name.startsWith("payload/"),
    )
  )
    throw new OutputError("Invalid payload root");
  return entries;
}
