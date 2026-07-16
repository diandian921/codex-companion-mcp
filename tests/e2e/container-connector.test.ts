import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("cc container connector reaches the host daemon without Codex credentials", {
  skip: process.env.RUN_CONTAINER_E2E !== "1",
  timeout: 180_000
}, async (t) => {
  const projectRoot = process.cwd();
  assert.match(projectRoot, /^\/Users\/[^/]+\/workspace\//);
  const fixture = mkdtempSync(path.join(projectRoot, ".cc-connector-e2e-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  writeFileSync(path.join(fixture, "marker.txt"), "BEFORE\n");
  execFileSync("git", ["init", "-q"], { cwd: fixture });
  execFileSync("git", ["config", "user.name", "Companion E2E"], { cwd: fixture });
  execFileSync("git", ["config", "user.email", "e2e@example.invalid"], { cwd: fixture });
  execFileSync("git", ["add", "."], { cwd: fixture });
  execFileSync("git", ["commit", "-q", "-m", "test: initial"], { cwd: fixture });

  const credentialProbe = execFileSync("docker", [
    "exec", "cc", "sh", "-lc",
    "test ! -e /home/claude/.codex/auth.json && test -r /home/claude/.config/codex-companion/token"
  ]);
  assert.equal(credentialProbe.length, 0);
  const transport = new StdioClientTransport({
    command: "docker",
    args: [
      "exec", "-i", "cc", "node",
      "/workspace/codex-companion-mcp/claude-plugin/scripts/connector.mjs"
    ],
    stderr: "pipe"
  });
  const client = new Client({ name: "cc-container-e2e", version: "1.0.0" });
  t.after(async () => client.close());
  await client.connect(transport);
  const setup = await client.callTool({ name: "setup", arguments: {} });
  assert.equal((setup.structuredContent as { ready: boolean }).ready, true);

  const job = await client.callTool({
    name: "task",
    arguments: {
      cwd: `/workspace/codex-companion-mcp/${path.basename(fixture)}`,
      prompt: "Replace marker.txt with exactly AFTER followed by one newline. Do not change any other file."
    }
  });
  const jobId = String((job.structuredContent as { jobId: string }).jobId);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const status = await client.callTool({ name: "status", arguments: { jobId, waitMs: 5_000 } });
    const record = (status.structuredContent as { job: Record<string, unknown> }).job;
    if (record.status === "completed") break;
    if (["failed", "cancelled", "interrupted"].includes(String(record.status))) {
      throw new Error(`container task ended as ${record.status}: ${JSON.stringify(record)}`);
    }
  }
  assert.equal(readFileSync(path.join(fixture, "marker.txt"), "utf8"), "AFTER\n");
});
