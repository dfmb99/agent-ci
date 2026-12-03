import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";

const product = "agentci-cloudflare-fixture-v1";
const jobs = new Set(["build", "unit", "integration"]);
const variants = new Set(["pass", "fail", "retry", "slow", "expire"]);

createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/healthz") {
    response.writeHead(204).end();
    return;
  }
  if (request.method !== "POST" || request.url !== "/verify") {
    response.writeHead(404).end();
    return;
  }
  try {
    let source = "";
    for await (const chunk of request) {
      source += chunk;
      if (source.length > 1024) {
        response.writeHead(413).end();
        return;
      }
    }
    const { job, variant, ordinal, input } = JSON.parse(source);
    if (
      !jobs.has(job) ||
      !variants.has(variant) ||
      !Number.isInteger(ordinal)
    ) {
      response.writeHead(400).end();
      return;
    }
    if (variant === "retry" && job === "build" && ordinal === 1) {
      response.writeHead(503).end();
      return;
    }
    if (variant === "slow" && job === "unit") await setTimeout(8000);
    if (variant === "expire" && job === "build" && ordinal === 1) {
      await setTimeout(40000);
    }
    const ok =
      job === "build"
        ? !input || input === product
        : input === product && !(job === "unit" && variant === "fail");
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        ok,
        ...(job === "build" && ok ? { product } : {}),
      }),
    );
  } catch {
    response.writeHead(400).end();
  }
}).listen(8080, "0.0.0.0");
