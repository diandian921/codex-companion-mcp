import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";

// The release version, which the server reports as its own.
const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

test("an MCP client can inspect host Codex readiness through setup", async (t) => {
  const backend: CodexBackend = {
    async probe() {
      return {
        available: true,
        authenticated: true,
        codexVersion: "0.144.1",
        backend: "app-server"
      };
    },
    async review() {
      throw new Error("review is not used by this test");
    },
    async task() {
      throw new Error("task is not used by this test");
    },
    async transfer() {
      throw new Error("transfer is not used by this test");
    }
  };

  const server = createCompanionMcpServer({
    backend,
    publicRoots: ["/workspace"]
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  t.after(async () => {
    await client.close();
    await server.close();
  });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tools = await client.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === "setup"));

  // Clients that defer tool loading decide from the instructions alone whether to look for
  // these tools; Claude Code reads at most 4,096 characters of them.
  const instructions = client.getInstructions() ?? "";
  assert.match(instructions, /Codex/);
  assert.match(instructions, /`status`[\s\S]*`result`/);
  assert.ok(instructions.length <= 4_096, `instructions are ${instructions.length} characters`);

  const result = await client.callTool({ name: "setup", arguments: {} });
  assert.deepEqual(result.structuredContent, {
    ready: true,
    serverVersion: packageVersion,
    codexVersion: "0.144.1",
    authenticated: true,
    backend: "app-server",
    allowedRoots: ["/workspace"],
    profile: "sandboxed",
    capabilities: [
      "review", "adversarial_review", "stop_gate_acquire", "task", "resume", "export_result", "status", "result", "artifact", "cancel", "recent_jobs", "transfer"
    ]
  });
});
