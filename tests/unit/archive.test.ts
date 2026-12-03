import { expect, test } from "vitest";
import { pack } from "tar-stream";
import type { Header } from "tar-stream";
import {
  validatePayload,
  writeArchive,
} from "../../packages/execution/archive.js";
import { captureLogs } from "../../packages/execution/logs.js";

async function raw(...headers: Header[]) {
  const writer = pack();
  const drained = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of writer)
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    return Buffer.concat(chunks);
  })();
  for (const header of headers) writer.entry(header, Buffer.alloc(0));
  writer.finalize();
  return drained;
}

test.each([
  { name: "../payload", type: "file" },
  { name: "/payload", type: "file" },
  { name: "payload", type: "symlink", linkname: "/etc/passwd" },
  { name: "payload", type: "link", linkname: "somewhere" },
  { name: "payload/file", type: "file" },
  { name: "payload/../escape", type: "file" },
] as Header[])("rejects unsafe archive header $name $type", async (header) => {
  await expect(validatePayload(await raw(header))).rejects.toThrow();
});
test("canonical payload masks special modes", async () => {
  const input = [
    {
      name: "payload",
      type: "file" as const,
      mode: 0o4777,
      data: Buffer.from("x"),
    },
  ];
  const validated = await validatePayload(await writeArchive(input));
  expect(validated[0].mode).toBe(0o755);
});
test("redacts a secret split across stream chunks and bounds output", () => {
  const logs = captureLogs(["long-secret"]);
  logs.add("stdout", Buffer.from("prefix long-"));
  logs.add("stdout", Buffer.from("secret suffix\n"));
  logs.add("stderr", Buffer.alloc(200_000, "x"));
  const result = logs.finish();
  expect(result).toContainEqual(
    expect.objectContaining({ text: "prefix [REDACTED] suffix" }),
  );
  expect(result).toContainEqual(
    expect.objectContaining({ text: "stderr log truncated" }),
  );
  expect(result.every((item) => item.text.length <= 4096)).toBe(true);
});
