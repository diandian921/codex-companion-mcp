import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { JobStore } from "../../src/jobs/job-store.js";

test("LaunchAgent restart interrupts running jobs and preserves completed results", {
  skip: process.env.RUN_LAUNCHAGENT_E2E !== "1",
  timeout: 60_000
}, async (t) => {
  const stateRoot = path.join(os.homedir(), ".codex-companion");
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  const completed = store.listByOwner("cc").find((job) => job.status === "completed" && job.result !== undefined);
  assert.ok(completed, "a completed cc E2E job is required");
  const interrupted = store.create({
    ownerClientId: "cc",
    tool: "task",
    repoRoot: process.cwd(),
    input: { cwd: process.cwd(), prompt: "restart reconciliation fixture" }
  });
  store.transition(interrupted.jobId, "running", { workerPid: 999_999 });
  store.close();

  execFileSync(process.execPath, [path.join(process.cwd(), "dist", "cli", "main.js"), "restart"]);
  await waitHealth();
  const token = readFileSync(path.join(stateRoot, "tokens", "cc"), "utf8").trim();
  const client = new Client({ name: "launchagent-e2e", version: "1.0.0" });
  t.after(async () => client.close());
  await client.connect(new StreamableHTTPClientTransport(
    new URL("http://127.0.0.1:47831/mcp"),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }
  ) as unknown as Transport);
  const status = await client.callTool({ name: "status", arguments: { jobId: interrupted.jobId } });
  assert.equal((status.structuredContent as { job: { status: string } }).job.status, "interrupted");
  const result = await client.callTool({ name: "result", arguments: { jobId: completed.jobId } });
  assert.equal(result.isError, undefined);
  assert.equal((result.structuredContent as { status: string }).status, "completed");
});

async function waitHealth(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch("http://127.0.0.1:47831/healthz")).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("LaunchAgent did not become healthy after restart");
}
