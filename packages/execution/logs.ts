import type { LogRecord } from "../contracts/worker.js";

const maxStream = 128 * 1024;

export function redact(value: string, secrets: string[]) {
  for (const secret of secrets)
    if (secret.length >= 4) value = value.replaceAll(secret, "[REDACTED]");
  return value;
}

export function captureLogs(secrets: string[]) {
  const data = {
    stdout: {
      size: 0,
      chunks: [] as { bytes: Buffer; at: string }[],
      truncated: false,
    },
    stderr: {
      size: 0,
      chunks: [] as { bytes: Buffer; at: string }[],
      truncated: false,
    },
  };
  return {
    add(name: "stdout" | "stderr", chunk: Buffer) {
      const entry = data[name];
      const bytes = chunk.subarray(0, Math.max(0, maxStream - entry.size));
      if (bytes.length > 0)
        entry.chunks.push({ bytes, at: new Date().toISOString() });
      entry.size += bytes.length;
      entry.truncated ||= bytes.length !== chunk.length;
    },
    finish(): LogRecord[] {
      const records: LogRecord[] = [];
      for (const stream of ["stdout", "stderr"] as const) {
        const { chunks, truncated } = data[stream];
        if (!chunks.length) continue;
        const raw = Buffer.concat(chunks.map(({ bytes }) => bytes));
        const text = redact(raw.toString("utf8"), secrets);
        const guardSize =
          Math.max(0, ...secrets.map((secret) => secret.length)) + 4;
        const guarded = truncated
          ? text.slice(0, Math.max(0, text.length - guardSize))
          : text;
        let chunk = 0;
        let boundary = chunks[0].bytes.length;
        let cursor = 0;
        for (const line of guarded.split(/\r?\n/).slice(0, 480)) {
          while (cursor >= boundary && chunk + 1 < chunks.length)
            boundary += chunks[++chunk].bytes.length;
          for (let start = 0; start < Math.max(1, line.length); start += 4096) {
            records.push({
              at: chunks[chunk].at,
              stream,
              text: line.slice(start, start + 4096),
            });
          }
          cursor += Buffer.byteLength(line) + 1;
        }
        if (truncated || guarded.split("\n").length > 480) {
          records.push({
            at: new Date().toISOString(),
            stream: "system",
            text: stream + " log truncated",
          });
        }
      }
      return records.sort((a, b) => a.at.localeCompare(b.at)).slice(0, 1024);
    },
  };
}
