import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

export interface ProcessOptions {
  input?: Buffer | string;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void;
}

export async function processCommand(
  program: string,
  args: string[],
  options: ProcessOptions = {},
) {
  const signals = [
    options.signal,
    ...(options.timeoutMs ? [AbortSignal.timeout(options.timeoutMs)] : []),
  ].filter((signal) => signal !== undefined);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  return new Promise<{ code: number; stdout: Buffer; stderr: Buffer }>(
    (resolve, reject) => {
      const child = spawn(program, args, {
        stdio: ["pipe", "pipe", "pipe"],
        signal,
        windowsHide: true,
      });
      const data = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      let bytes = 0;
      let overflow = false;
      function consume(stream: Readable, name: keyof typeof data) {
        stream.on("data", (chunk: Buffer) => {
          if (options.onOutput) {
            options.onOutput(name, chunk);
            return;
          }
          bytes += chunk.length;
          if (bytes <= (options.maxBytes ?? 1024 * 1024))
            data[name].push(chunk);
          else if (!overflow) {
            overflow = true;
            child.kill();
          }
        });
      }
      consume(child.stdout, "stdout");
      consume(child.stderr, "stderr");
      child.stdin.on("error", () => {
        /* Exit status determines whether input was accepted. */
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (overflow) reject(new Error(program + " output exceeds limit"));
        else if (code === null)
          reject(new Error(program + " exited by signal"));
        else
          resolve({
            code,
            stdout: Buffer.concat(data.stdout),
            stderr: Buffer.concat(data.stderr),
          });
      });
      child.stdin.end(options.input);
    },
  );
}

export async function docker(args: string[], options: ProcessOptions = {}) {
  const result = await processCommand("docker", args, {
    timeoutMs: 15_000,
    ...options,
  });
  if (result.code !== 0) throw new Error("Docker operation failed: " + args[0]);
  return result.stdout;
}
