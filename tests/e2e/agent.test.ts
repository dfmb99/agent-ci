import { createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { z } from "zod";
import { addCommit, workflowPath } from "../../examples/setup.js";
import { system, until } from "../helpers/system.js";

const workflow = `version: 1
name: agent
jobs:
  verify:
    image: node:22
    commands: ["cp report.xml generated.xml", "echo diagnostic >&2"]
    reports: {junit: generated.xml}
`;

test("MCP consumes structured JUnit failure and submits corrected commit; signed webhook triggers one run", async () => {
  const app = await system({ leaseMs: 12_000 });
  const worker = spawn(process.execPath, ["dist/apps/worker/main.js"], {
    env: app.env,
    stdio: "inherit",
  });
  const mcp = new Client({ name: "agentci-e2e", version: "1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/apps/mcp/main.js"],
    env: {
      AGENTCI_URL: app.env.AGENTCI_URL,
      AGENTCI_USER_TOKEN: app.env.AGENTCI_USER_TOKEN,
    },
  });
  try {
    await mcp.connect(transport);
    const tools = await mcp.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      "cancel_verification",
      "get_verification_result",
      "get_verification_status",
      "submit_verification",
    ]);
    const bad = await addCommit(app.repo, workflow, {
      "report.xml":
        '<testsuite><testcase classname="calc" name="addition">' +
        '<failure message="expected 5">actual 4</failure></testcase></testsuite>',
    });
    const good = await addCommit(app.repo, workflow, {
      "report.xml":
        '<testsuite><testcase classname="calc" name="addition"/></testsuite>',
    });
    async function run(revision: string) {
      const accepted = await mcp.callTool({
        name: "submit_verification",
        arguments: {
          repository: "demo",
          commit_sha: revision,
          workflow_path: workflowPath,
        },
      });
      expect(accepted.isError).toBeFalsy();
      const { run_id: id } = z
        .object({ run_id: z.uuid() })
        .parse(accepted.structuredContent);
      await until(async () => {
        const status = await mcp.callTool({
          name: "get_verification_status",
          arguments: { run_id: id },
        });
        const fields = z
          .object({ completed_at: z.string().nullable() })
          .parse(status.structuredContent);
        return fields.completed_at ? status : undefined;
      });
      return (
        await mcp.callTool({
          name: "get_verification_result",
          arguments: { run_id: id },
        })
      ).structuredContent;
    }
    await expect(run(bad)).resolves.toMatchObject({
      commit_sha: bad,
      status: "FAILED",
      required_checks_passed: false,
      jobs: [
        {
          attempts: [
            {
              failure_kind: "TEST_FAILURE",
              exit_code: 0,
              log_excerpt: ["diagnostic", ""],
              report: {
                tests: 1,
                failed: 1,
                failures: [
                  { name: "calc.addition", detail: "expected 5\nactual 4" },
                ],
              },
            },
          ],
        },
      ],
    });
    await expect(run(good)).resolves.toMatchObject({
      commit_sha: good,
      status: "SUCCEEDED",
      required_checks_passed: true,
    });
    const next = await app.submit(good);
    const cancel = await mcp.callTool({
      name: "cancel_verification",
      arguments: { run_id: next.run_id },
    });
    expect(cancel.isError).toBeFalsy();
    expect(cancel.structuredContent).toMatchObject({
      cancel_requested_at: expect.any(String),
    });

    const send = async (raw: string, delivery: string, signature?: string) =>
      fetch(app.env.AGENTCI_URL + "/v1/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-delivery": delivery,
          "x-github-event": "push",
          "x-hub-signature-256":
            signature ??
            "sha256=" +
              createHmac("sha256", app.githubSecret).update(raw).digest("hex"),
        },
        body: raw,
      });
    const data = (sha: string, ref = "refs/heads/main") =>
      JSON.stringify(
        { after: sha, ref, repository: { full_name: "trusted/demo" } },
        null,
        2,
      );
    expect(
      (await send(data(good), "signed-1", "sha256=" + "0".repeat(64))).status,
    ).toBe(401);
    expect(
      (await send(data(good, "refs/heads/untrusted"), "signed-1")).status,
    ).toBe(404);
    const first = await send(data(good), "signed-1");
    expect(first.status).toBe(202);
    const given = (await first.json()) as { run_id: string };
    const replay = await Promise.all(
      ["signed-1", "tampered-delivery-id"].map((delivery) =>
        send(data(good), delivery),
      ),
    );
    expect(await Promise.all(replay.map((request) => request.json()))).toEqual([
      given,
      given,
    ]);
    expect((await send(data(bad), "signed-1")).status).toBe(409);
    await until(
      async () =>
        (await app.engine.getRun(given.run_id)).completed_at ?? undefined,
    );
    expect(await app.engine.getRun(given.run_id)).toMatchObject({
      state: "SUCCEEDED",
      commit_sha: good,
    });
  } finally {
    await mcp.close();
    if (worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, "exit");
      worker.kill();
      await exited;
    }
    await app.close();
  }
}, 70_000);
