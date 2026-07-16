import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { startDaemon } from "../../src/server/main.js";
import { generateClientToken } from "../../src/server/token-cli.js";

test("real App Server imports an uploaded Claude transcript", {
  skip: process.env.RUN_REAL_CODEX_E2E !== "1",
  timeout: 60_000
}, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-transfer-e2e-"));
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  const tokenFile = path.join(root, "token");
  mkdirSync(workspace);
  generateClientToken({ clientId: "transfer", stateRoot: state, tokenFile });
  const daemon = startDaemon({ ...process.env, CODEX_COMPANION_PROJECT_ROOT: process.cwd(), CODEX_COMPANION_STATE_ROOT: state, CODEX_COMPANION_WORKSPACE: workspace, CODEX_COMPANION_PUBLIC_ROOTS: `/workspace,${workspace}`, CODEX_COMPANION_PORT: "0" });
  await new Promise<void>((resolve) => daemon.listener.once("listening", resolve));
  t.after(async () => {
    await daemon.close();
    if (process.env.KEEP_E2E_FIXTURE === "1") console.error(`Transfer fixture retained: ${root}`);
    else rmSync(root, { recursive: true, force: true });
  });
  const port = (daemon.listener.address() as AddressInfo).port;
  const token = readFileSync(tokenFile, "utf8").trim();
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const client = new Client({ name: "transfer-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }) as unknown as Transport);
  t.after(() => client.close());
  const transcript = process.env.REAL_CLAUDE_TRANSCRIPT
    ? readFileSync(process.env.REAL_CLAUDE_TRANSCRIPT, "utf8")
    : syntheticTranscript(workspace);
  const uploaded = await fetch(new URL(`http://127.0.0.1:${port}/uploads`), { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/x-ndjson" }, body: transcript });
  const uploadId = String((await uploaded.json() as { uploadId: string }).uploadId);
  const submitted = await client.callTool({ name: "transfer", arguments: { cwd: "/workspace", uploadId } });
  const jobId = String((submitted.structuredContent as { jobId: string }).jobId);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = await client.callTool({ name: "status", arguments: { jobId } });
    const body = status.structuredContent as { job?: Record<string, unknown> };
    const job = body.job ?? (status.structuredContent as Record<string, unknown>);
    if (["completed", "failed"].includes(String(job.status))) {
      assert.equal(job.status, "completed", JSON.stringify(job, null, 2));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("transfer timeout");
});

function syntheticTranscript(workspace: string): string {
  const sessionId = "63333333-3333-4333-8333-333333333333";
  const now = new Date().toISOString();
  return [
    { parentUuid: null, isSidechain: false, userType: "external", cwd: workspace, sessionId, version: "1.0.0", gitBranch: "", type: "user", message: { role: "user", content: "Remember ORANGE." }, uuid: "64444444-4444-4444-8444-444444444444", timestamp: now },
    { parentUuid: "64444444-4444-4444-8444-444444444444", isSidechain: false, userType: "external", cwd: workspace, sessionId, version: "1.0.0", gitBranch: "", type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ORANGE" }] }, uuid: "65555555-5555-4555-8555-555555555555", timestamp: now }
  ].map((value) => JSON.stringify(value)).join("\n") + "\n";
}
