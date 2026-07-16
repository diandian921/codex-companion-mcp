import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { AppServerBackend } from "../../src/backend/app-server/app-server-backend.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";

const runReal = process.env.RUN_REAL_CODEX_E2E === "1";

test("setup reuses the authenticated host Codex App Server", { skip: !runReal }, async (t) => {
  const runtimeCodexHome = mkdtempSync(path.join(tmpdir(), "codex-companion-home-"));
  t.after(() => rmSync(runtimeCodexHome, { recursive: true, force: true }));
  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: "/Users/your-user/workspace",
    runtimeCodexHome
  });
  const server = createCompanionMcpServer({ backend, publicRoots: ["/workspace"] });
  const client = new Client({ name: "real-e2e-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  t.after(async () => {
    await client.close();
    await server.close();
  });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const result = await client.callTool({ name: "setup", arguments: {} });
  const setup = result.structuredContent as Record<string, unknown>;
  assert.equal(result.isError, undefined);
  assert.equal(setup.ready, true);
  assert.equal(setup.authenticated, true);
  assert.equal(setup.backend, "app-server");
  assert.match(String(setup.codexVersion), /^0\.144\.1$/);
});

test(
  "the App Server backend performs a native read-only review",
  { skip: !runReal, timeout: 180_000 },
  async (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), "codex-companion-review-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Codex Companion Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "codex-companion@example.invalid"], { cwd: repo });
  writeFileSync(path.join(repo, "runner.js"), "export function run(command) { return command; }\n");
  execFileSync("git", ["add", "runner.js"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "test: initial review fixture"], { cwd: repo });

  const changed = [
    'import { execSync } from "node:child_process";',
    "export function run(command) {",
    "  return execSync(command).toString();",
    "}",
    ""
  ].join("\n");
  writeFileSync(path.join(repo, "runner.js"), changed);

  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: repo,
    runtimeCodexHome: path.join(repo, ".codex-home")
  });
  const events: string[] = [];
  const result = await backend.review({
    cwd: repo,
    target: { type: "uncommittedChanges" },
    onProgress(event) {
      events.push(event.phase);
    }
  });

  assert.equal(result.status, 0);
  assert.match(result.threadId, /^[0-9a-f-]{20,}$/i);
  assert.equal(typeof result.reviewText, "string");
  assert.ok(events.includes("starting"));
  assert.equal(readFileSync(path.join(repo, "runner.js"), "utf8"), changed);
  }
);
