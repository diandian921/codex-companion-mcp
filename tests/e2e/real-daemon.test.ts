import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { startDaemon } from "../../src/server/main.js";
import { generateClientToken } from "../../src/server/token-cli.js";

const runReal = process.env.RUN_REAL_CODEX_E2E === "1";

test("real daemon serves host and container identities across the full job lifecycle", {
  skip: !runReal,
  timeout: 420_000
}, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-daemon-e2e-"));
  const workspace = path.join(root, "workspace");
  const stateRoot = path.join(root, "state");
  const hostTokenFile = path.join(root, "host.token");
  const ccTokenFile = path.join(root, "cc.token");
  createReviewRepo(path.join(workspace, "repo-a"));
  createTaskRepo(path.join(workspace, "repo-b"));
  generateClientToken({ clientId: "host", stateRoot, tokenFile: hostTokenFile });
  generateClientToken({ clientId: "cc", stateRoot, tokenFile: ccTokenFile });
  const daemon = startDaemon({
    ...process.env,
    CODEX_COMPANION_PROJECT_ROOT: process.cwd(),
    CODEX_COMPANION_STATE_ROOT: stateRoot,
    CODEX_COMPANION_WORKSPACE: workspace,
    CODEX_COMPANION_PUBLIC_ROOTS: `/workspace,${workspace}`,
    CODEX_COMPANION_PORT: "0"
  });
  t.after(async () => {
    await daemon.close();
    if (process.env.KEEP_E2E_FIXTURE === "1") console.error(`E2E fixture retained: ${root}`);
    else rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => daemon.listener.once("listening", resolve));
  const port = (daemon.listener.address() as AddressInfo).port;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const host = await connect(url, readFileSync(hostTokenFile, "utf8").trim(), "host-e2e");
  const cc = await connect(url, readFileSync(ccTokenFile, "utf8").trim(), "cc-e2e");
  t.after(async () => { await host.close(); await cc.close(); });

  const setup = await host.callTool({ name: "setup", arguments: {} });
  assert.equal((setup.structuredContent as { ready: boolean }).ready, true);

  const reviewFile = path.join(workspace, "repo-a", "runner.js");
  const beforeReview = readFileSync(reviewFile, "utf8");
  const reviewJob = jobId(await host.callTool({
    name: "review",
    arguments: { cwd: "/workspace/repo-a", target: { type: "uncommittedChanges" }, shared: true }
  }));
  const review = await waitTerminal(host, reviewJob);
  assertCompleted(review);
  assert.equal(readFileSync(reviewFile, "utf8"), beforeReview);
  assert.match(JSON.stringify(review.result), /execSync|command|finding|review/i);
  assert.equal((review.result as { workspaceDrifted?: boolean }).workspaceDrifted, false);

  const taskJob = jobId(await cc.callTool({
    name: "task",
    arguments: {
      cwd: "/workspace/repo-b",
      prompt: "Edit marker.txt and replace its entire contents with exactly AFTER followed by one newline. Do not change any other file.",
      shared: true
    }
  }));
  const task = await waitTerminal(cc, taskJob);
  assertCompleted(task);
  assert.equal(readFileSync(path.join(workspace, "repo-b", "marker.txt"), "utf8"), "AFTER\n");

  const resumeJob = jobId(await host.callTool({
    name: "resume",
    arguments: {
      jobId: taskJob,
      prompt: "Read marker.txt and report its exact contents. Do not modify any files.",
      readOnly: true
    }
  }));
  const resumed = await waitTerminal(host, resumeJob);
  assertCompleted(resumed);
  assert.equal(resumed.threadId, task.threadId);
  assert.match(JSON.stringify(resumed.result), /AFTER/);

  const cancelJob = jobId(await host.callTool({
    name: "adversarial_review",
    arguments: { cwd: "/workspace/repo-a", focus: "Inspect every relevant security edge case in depth." }
  }));
  await waitStatus(host, cancelJob, "running");
  const cancelStarted = Date.now();
  await host.callTool({ name: "cancel", arguments: { jobId: cancelJob } });
  const cancelled = await waitTerminal(host, cancelJob, 10_000);
  assert.equal(cancelled.status, "cancelled");
  assert.ok(Date.now() - cancelStarted < 5_000);

  const transcript = process.env.REAL_CLAUDE_TRANSCRIPT
    ? readFileSync(process.env.REAL_CLAUDE_TRANSCRIPT, "utf8")
    : standardTranscript(path.join(workspace, "repo-b"));
  const uploaded = await fetch(new URL(`http://127.0.0.1:${port}/uploads`), {
    method: "POST",
    headers: {
      authorization: `Bearer ${readFileSync(ccTokenFile, "utf8").trim()}`,
      "content-type": "application/x-ndjson"
    },
    body: transcript
  });
  assert.equal(uploaded.status, 201);
  const uploadId = String((await uploaded.json() as { uploadId: string }).uploadId);
  const transferJob = jobId(await cc.callTool({
    name: "transfer",
    arguments: { cwd: "/workspace/repo-b", uploadId }
  }));
  const transfer = await waitTerminal(cc, transferJob);
  assertCompleted(transfer);
  assert.match(String(transfer.threadId), /^[0-9a-f-]{20,}$/i);
  assert.deepEqual(
    readdirSync(path.join(stateRoot, "runtime-home", ".claude", "projects")),
    []
  );
});

async function connect(url: URL, token: string, name: string): Promise<Client> {
  const client = new Client({ name, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  await client.connect(transport);
  return client;
}

function jobId(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return String((result.structuredContent as { jobId: string }).jobId);
}

async function waitStatus(client: Client, id: string, expected: string, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await client.callTool({ name: "status", arguments: { jobId: id } });
    const job = unwrapStatus(result.structuredContent);
    if (job.status === expected) return job;
    if (["completed", "failed", "cancelled", "interrupted"].includes(String(job.status))) {
      throw new Error(`Job reached ${job.status} while waiting for ${expected}: ${JSON.stringify(job)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${expected}`);
}

async function waitTerminal(client: Client, id: string, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await client.callTool({ name: "status", arguments: { jobId: id } });
    const job = unwrapStatus(status.structuredContent);
    if (["completed", "failed", "cancelled", "interrupted"].includes(String(job.status))) {
      // `status` gives the lifecycle only; the answer comes from `result`, as for any client.
      if (!job.resultAvailable) return job;
      const body = (await client.callTool({ name: "result", arguments: { jobId: id } })).structuredContent as Record<string, unknown>;
      return { ...job, result: body.result ?? body };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for terminal job ${id}`);
}

function unwrapStatus(value: unknown): Record<string, unknown> {
  const body = value as { job?: Record<string, unknown> };
  return body.job ?? (value as Record<string, unknown>);
}

function createReviewRepo(repo: string): void {
  execFileSync("mkdir", ["-p", repo]);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Companion E2E"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "e2e@example.invalid"], { cwd: repo });
  writeFileSync(path.join(repo, "runner.js"), "export function run(value) { return value; }\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "test: initial fixture"], { cwd: repo });
  writeFileSync(path.join(repo, "runner.js"), 'import { execSync } from "node:child_process";\nexport function run(value) { return execSync(value).toString(); }\n');
}

function createTaskRepo(repo: string): void {
  execFileSync("mkdir", ["-p", repo]);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Companion E2E"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "e2e@example.invalid"], { cwd: repo });
  writeFileSync(path.join(repo, "marker.txt"), "BEFORE\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "test: initial fixture"], { cwd: repo });
}

function standardTranscript(cwd: string): string {
  const sessionId = "33333333-3333-4333-8333-333333333333";
  const now = new Date().toISOString();
  return [
    { parentUuid: null, isSidechain: false, userType: "external", cwd, sessionId, version: "1.0.0", gitBranch: "", type: "user", message: { role: "user", content: "Remember the word ORANGE." }, uuid: "44444444-4444-4444-8444-444444444444", timestamp: now },
    { parentUuid: "44444444-4444-4444-8444-444444444444", isSidechain: false, userType: "external", cwd, sessionId, version: "1.0.0", gitBranch: "", type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "I will remember ORANGE." }] }, uuid: "55555555-5555-4555-8555-555555555555", timestamp: now }
  ].map((value) => JSON.stringify(value)).join("\n") + "\n";
}

function assertCompleted(job: Record<string, unknown>): void {
  assert.equal(job.status, "completed", JSON.stringify(job, null, 2));
}
