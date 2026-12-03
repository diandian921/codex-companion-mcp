import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { ReadinessGate } from "../../src/backend/readiness-gate.js";
import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { WorkspacePolicy } from "../../src/policy/workspace-policy.js";
import { CompanionService } from "../../src/service/companion-service.js";
import { ArtifactStore } from "../../src/artifacts/artifact-store.js";
import { UploadStore } from "../../src/transfer/upload-store.js";
import { removeAfterTests } from "../support/cleanup.js";

test("review returns quickly and status/result survive the original MCP call", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-tools-"));
  removeAfterTests(root);
  let release!: () => void;
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review(request) {
      request.onProgress?.({ phase: "reviewing", message: "review started" });
      await new Promise<void>((resolve) => (release = resolve));
      return { status: 0, threadId: "11111111-1111-4111-8111-111111111111", reviewText: "ok", stderr: "" };
    },
    async task() {
      throw new Error("task is not used by this test");
    },
    async transfer() {
      throw new Error("transfer is not used by this test");
    }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  const server = createCompanionMcpServer({
    backend,
    publicRoots: ["/workspace"],
    service,
    clientId: "client-a"
  });
  const client = new Client({ name: "job-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const listed = (await client.listTools()).tools;
  const reviewSchema = JSON.stringify(listed.find((tool) => tool.name === "review")?.inputSchema);
  for (const target of ["uncommittedChanges", "baseBranch", "commit", "custom"]) {
    assert.match(reviewSchema, new RegExp(target));
  }
  // Job-producing tools must steer the autonomous flow through both lifecycle wait and
  // terminal-body retrieval; status intentionally exposes metadata only.
  for (const name of ["review", "task", "adversarial_review"]) {
    const description = listed.find((tool) => tool.name === name)?.description ?? "";
    assert.match(description, /call `status`/i);
    assert.match(description, /call `result`/i);
  }
  assert.match(
    listed.find((tool) => tool.name === "status")?.description ?? "",
    /call `result`/i
  );

  const submitted = await client.callTool({
    name: "review",
    arguments: {
      cwd: "/workspace",
      target: { type: "custom", instructions: "confidential review instructions" }
    }
  });
  const submittedJson = JSON.stringify(submitted.structuredContent);
  assert.doesNotMatch(submittedJson, /confidential review instructions/);
  for (const internalField of ["ownerClientId", "repoRoot", "workerPid", "input", "result", "partialResult"]) {
    assert.equal(Object.hasOwn(submitted.structuredContent as object, internalField), false);
  }
  const jobId = String((submitted.structuredContent as { jobId: string }).jobId);
  const progressMessages: string[] = [];
  const running = await client.callTool(
    { name: "status", arguments: { jobId, waitMs: 1_000, afterSeq: 0 } },
    { onprogress: (progress) => progressMessages.push(String(progress.message)) }
  );
  const runningBody = running.structuredContent as {
    job: { status: string };
    events: Array<{ seq: number; phase: string }>;
    nextSeq: number;
  };
  assert.equal(runningBody.job.status, "running");
  assert.equal(runningBody.events[0]?.phase, "reviewing");
  assert.equal(runningBody.nextSeq, runningBody.events[0]?.seq);
  assert.match(progressMessages[0] ?? "", /reviewing: review started/);
  release();
  await eventually(async () => {
    const result = await client.callTool({
      name: "status",
      arguments: { jobId, afterSeq: runningBody.nextSeq }
    });
    return (result.structuredContent as { job?: { status?: string } })?.job?.status === "completed";
  });
  const result = await client.callTool({ name: "result", arguments: { jobId } });
  assert.equal(
    ((result.structuredContent as { result: { reviewText: string } }).result).reviewText,
    "ok"
  );
  assert.throws(() => service.status("client-b", jobId), /does not belong/);
});

test("Stop gate MCP acquisition is atomic and available to review-only clients", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-stop-gate-tool-"));
  removeAfterTests(root);
  const requests: Array<{ readOnly?: boolean; prompt: string }> = [];
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("custom executor is used"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    executor: async (job, signal) => {
      requests.push(job.input as { readOnly?: boolean; prompt: string });
      if (requests.length === 1) {
        await new Promise<void>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        );
      }
      return {
        result: { finalMessage: "ALLOW: verified" },
        threadId: "33333333-3333-4333-8333-333333333333"
      };
    }
  });
  const server = createCompanionMcpServer({
    backend,
    publicRoots: ["/workspace"],
    service,
    clientId: "reviewer",
    capabilities: ["review"]
  });
  const client = new Client({ name: "stop-gate-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const arguments_ = {
    cwd: "/workspace",
    sessionKey: "a".repeat(64),
    fingerprint: "b".repeat(64),
    prompt: "read-only final gate"
  };
  const first = await client.callTool({ name: "stop_gate_acquire", arguments: arguments_ });
  const second = await client.callTool({ name: "stop_gate_acquire", arguments: arguments_ });
  const firstBody = first.structuredContent as { job: { jobId: string }; reused: boolean };
  const secondBody = second.structuredContent as { job: { jobId: string }; reused: boolean };
  assert.equal(firstBody.reused, false);
  assert.equal(secondBody.reused, true);
  assert.equal(secondBody.job.jobId, firstBody.job.jobId);
  await eventually(async () => requests.length === 1);
  assert.equal(requests[0]?.readOnly, true);
  const replacement = await client.callTool({
    name: "stop_gate_acquire",
    arguments: { ...arguments_, fingerprint: "c".repeat(64), prompt: "new response gate" }
  });
  const replacementBody = replacement.structuredContent as { job: { jobId: string }; reused: boolean };
  assert.equal(replacementBody.reused, false);
  assert.notEqual(replacementBody.job.jobId, firstBody.job.jobId);
  await eventually(async () => service.status("reviewer", firstBody.job.jobId).status === "cancelled");
  await eventually(async () => service.status("reviewer", replacementBody.job.jobId).status === "completed");
  assert.equal(requests.length, 2);
});

test("Stop gate does not reuse a completed verdict after the repository changes", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-stop-gate-workspace-"));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  removeAfterTests(root);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(path.join(repo, "marker.txt"), "before\n");
  execFileSync("git", ["add", "marker.txt"], { cwd: repo });
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test: initial"],
    { cwd: repo }
  );

  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("custom executor is used"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "state", "jobs.sqlite3"));
  let executions = 0;
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: repo, clientRoots: ["/workspace"] }),
    executor: async () => {
      executions += 1;
      return {
        result: { finalMessage: "ALLOW: verified current workspace" },
        threadId: `stop-gate-thread-${executions}`
      };
    }
  });
  const server = createCompanionMcpServer({
    backend,
    publicRoots: ["/workspace"],
    service,
    clientId: "reviewer",
    capabilities: ["review"]
  });
  const client = new Client({ name: "stop-gate-workspace-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await service.shutdown();
    store.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const arguments_ = {
    cwd: "/workspace",
    sessionKey: "d".repeat(64),
    fingerprint: "e".repeat(64),
    prompt: "review the current repository"
  };
  const first = await client.callTool({ name: "stop_gate_acquire", arguments: arguments_ });
  const firstBody = first.structuredContent as { job: { jobId: string }; reused: boolean };
  await eventually(async () => service.status("reviewer", firstBody.job.jobId).status === "completed");

  const unchanged = await client.callTool({ name: "stop_gate_acquire", arguments: arguments_ });
  const unchangedBody = unchanged.structuredContent as { job: { jobId: string }; reused: boolean };
  assert.equal(unchangedBody.reused, true);
  assert.equal(unchangedBody.job.jobId, firstBody.job.jobId);

  writeFileSync(path.join(repo, "marker.txt"), "after\n");
  const changed = await client.callTool({ name: "stop_gate_acquire", arguments: arguments_ });
  const changedBody = changed.structuredContent as { job: { jobId: string }; reused: boolean };
  assert.equal(changedBody.reused, false);
  assert.notEqual(changedBody.job.jobId, firstBody.job.jobId);
  await eventually(async () => service.status("reviewer", changedBody.job.jobId).status === "completed");
  assert.equal(executions, 2);
});

test("service re-enqueues persisted queued jobs but never re-runs interrupted jobs", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-recovery-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const canonicalRoot = realpathSync.native(root);
  const queued = store.create({
    ownerClientId: "client",
    tool: "task",
    repoRoot: canonicalRoot,
    input: { cwd: canonicalRoot, prompt: "queued" }
  });
  const interrupted = store.create({
    ownerClientId: "client",
    tool: "task",
    repoRoot: path.join(canonicalRoot, "other"),
    input: { cwd: canonicalRoot, prompt: "interrupted" }
  });
  store.transition(interrupted.jobId, "running");
  store.reconcileInterrupted();
  const executed: string[] = [];
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task(request) {
      executed.push(request.prompt);
      return { status: 0, threadId: "recovered", finalMessage: "ok", stderr: "", touchedFiles: [], commandExecutions: [] };
    },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  service.start();
  await eventually(async () => service.status("client", queued.jobId).status === "completed");
  assert.deepEqual(executed, ["queued"]);
  assert.equal(service.status("client", interrupted.jobId).status, "interrupted");
});

test("large terminal results become owner-bound bounded artifacts", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-artifact-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const job = store.create({ ownerClientId: "owner", tool: "task", repoRoot: root });
  store.transition(job.jobId, "running");
  store.transition(job.jobId, "completed", { result: { finalMessage: "x".repeat(600_000) } });
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    artifactStore: new ArtifactStore(path.join(root, "artifacts"))
  });
  const result = service.result("owner", job.jobId);
  const descriptor = (result.result as {
    artifact: { artifactId: string; size: number; sha256?: string };
  }).artifact;
  const artifactId = String(descriptor.artifactId);
  assert.match(descriptor.sha256 ?? "", /^[a-f0-9]{64}$/);
  const chunk = service.artifact("owner", artifactId, 0, 1_024);
  assert.equal(chunk.offset, 0);
  assert.equal(chunk.nextOffset, 1_024);
  assert.equal(Buffer.from(chunk.data, "base64").byteLength, 1_024);
  assert.throws(() => service.artifact("other", artifactId), /does not belong/);

  // A file that exists but is truncated/corrupt must not be treated as a valid artifact.
  writeFileSync(path.join(root, "artifacts", `${artifactId}.json`), "truncated", { mode: 0o600 });
  const repaired = service.artifact("owner", artifactId, 0, 64);
  assert.match(Buffer.from(repaired.data, "base64").toString("utf8"), /^\{"finalMessage"/);
});

test("an artifact can be read as text chunks that never split a character", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-artifact-text-"));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const job = store.create({ ownerClientId: "owner", tool: "task", repoRoot: root });
  store.transition(job.jobId, "running");
  // Characters of two, three and four bytes, so byte-sized chunks keep ending inside one.
  const finalMessage = "é漢\u{1f600}".repeat(60_000);
  store.transition(job.jobId, "completed", { result: { finalMessage } });
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    artifactStore: new ArtifactStore(path.join(root, "artifacts"))
  });
  const artifactId = (service.result("owner", job.jobId).result as { artifact: { artifactId: string } }).artifact.artifactId;

  let offset = 0;
  let text = "";
  for (let read = 0; read < 5; read += 1) {
    const chunk = service.artifact("owner", artifactId, offset, 7, "utf8");
    assert.equal(chunk.encoding, "utf8");
    assert.equal(chunk.offset, offset);
    assert.equal(chunk.nextOffset, offset + Buffer.byteLength(chunk.data));
    text += chunk.data;
    offset = chunk.nextOffset;
  }
  const serialized = JSON.stringify({ finalMessage });
  assert.equal(text, serialized.slice(0, text.length));
  assert.ok(text.length > 5);

  // A limit smaller than a character still yields that whole character.
  assert.equal([...service.artifact("owner", artifactId, offset, 1, "utf8").data].length, 1);
  // An offset inside a character (here the second byte of the first one, after the 17-byte
  // prefix) starts at the next whole character and says so.
  const inside = service.artifact("owner", artifactId, 18, 6, "utf8");
  assert.deepEqual({ offset: inside.offset, data: inside.data, nextOffset: inside.nextOffset }, {
    offset: 19,
    data: "\u6f22",
    nextOffset: 22
  });

  // The last chunk ends the artifact exactly, wherever its limit would have reached.
  const tailText = serialized.slice(-40);
  const tail = service.artifact("owner", artifactId, Buffer.byteLength(serialized) - Buffer.byteLength(tailText), 1_000, "utf8");
  assert.deepEqual({ data: tail.data, eof: tail.eof, nextOffset: tail.nextOffset }, {
    data: tailText,
    eof: true,
    nextOffset: Buffer.byteLength(serialized)
  });
});

test("MCP result stays bounded and never re-embeds a large partial result", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-bounded-result-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const job = store.create({
    ownerClientId: "owner",
    tool: "task",
    repoRoot: root,
    input: { cwd: root, prompt: "secret prompt that must not be returned" }
  });
  store.transition(job.jobId, "running");
  store.setPartialResult(job.jobId, "p".repeat(5 * 1024 * 1024));
  // Quotation marks: every one is escaped in the artifact's JSON and again in the tool result,
  // the worst case for the size of a text chunk.
  store.transition(job.jobId, "completed", { result: { finalMessage: '"'.repeat(600_000) } });
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    artifactStore: new ArtifactStore(path.join(root, "artifacts"))
  });
  const server = createCompanionMcpServer({
    backend,
    publicRoots: ["/workspace"],
    service,
    clientId: "owner"
  });
  const client = new Client({ name: "bounded-result-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const response = await client.callTool({ name: "result", arguments: { jobId: job.jobId } });
  const structured = response.structuredContent as {
    result: { artifact: { artifactId: string } };
    partialResult?: string;
  };
  assert.equal(structured.result.artifact.artifactId, job.jobId);
  assert.equal(structured.partialResult, undefined);
  assert.doesNotMatch(JSON.stringify(response), /secret prompt that must not be returned/);
  assert.ok(Buffer.byteLength(JSON.stringify(response)) < 64 * 1024, "MCP result must remain well below one SSE event");

  // The text block carries the same result for clients that read only `content`.
  const text = (response.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  assert.deepEqual(JSON.parse(text), response.structuredContent);

  // A text chunk requested without a size fits what Claude Code hands to the model directly
  // (results above 50,000 characters are written to a file instead).
  const chunk = await client.callTool({ name: "artifact", arguments: { artifactId: job.jobId, encoding: "utf8" } });
  const chunkBody = chunk.structuredContent as { data: string; encoding: string; eof: boolean };
  assert.equal(chunkBody.encoding, "utf8");
  assert.ok(chunkBody.data.startsWith('{"finalMessage":"\\"\\"'));
  assert.equal(chunkBody.eof, false);
  assert.ok(JSON.stringify(chunkBody).length <= 50_000, `default text chunk is ${JSON.stringify(chunkBody).length} characters`);
});

test("a queued Job revalidates its repo and rejects a symlink swap before execution", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-toctou-"));
  removeAfterTests(root);
  mkdirSync(path.join(root, "first"));
  mkdirSync(path.join(root, "queued"));
  const outside = mkdtempSync(path.join(tmpdir(), "companion-outside-"));
  removeAfterTests(outside);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  let release!: () => void;
  const executed: string[] = [];
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    executor: async (job) => {
      executed.push(job.repoRoot);
      if (executed.length === 1) await new Promise<void>((resolve) => (release = resolve));
      return { result: { ok: true } };
    }
  });
  const first = service.submitTask("client", { cwd: "/workspace/first", prompt: "first" });
  const queued = service.submitTask("client", { cwd: "/workspace/queued", prompt: "queued" });
  await eventually(async () => service.status("client", first.jobId).status === "running");
  rmSync(path.join(root, "queued"), { recursive: true, force: true });
  // (A junction needs no privilege on Windows; elsewhere this is a plain symlink.)
  symlinkSync(outside, path.join(root, "queued"), "junction");
  release();
  await eventually(async () => service.status("client", queued.jobId).status === "failed");
  assert.equal(executed.length, 1);
  assert.match(service.status("client", queued.jobId).errorMessage ?? "", /escapes|symbolic link/i);
});

test("different subdirectories of one Git repository share the same repo lock", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-repo-root-")));
  removeAfterTests(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(path.join(root, "a"));
  mkdirSync(path.join(root, "b"));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const releases: Array<() => void> = [];
  const started: string[] = [];
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    executor: async (job) => {
      started.push(job.jobId);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { result: { ok: true } };
    }
  });
  const one = service.submitTask("one", { cwd: "/workspace/a", prompt: "one" });
  const two = service.submitTask("two", { cwd: "/workspace/b", prompt: "two" });
  await eventually(async () => started.length === 1);
  releases.shift()?.();
  await eventually(async () => started.length === 2);
  releases.shift()?.();
  await eventually(async () => service.status("two", two.jobId).status === "completed");
  assert.equal(service.status("one", one.jobId).repoRoot, root);
  assert.equal(service.status("two", two.jobId).repoRoot, root);
});

test("a review-only MCP client cannot start a write task", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-readonly-"));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("must not start"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  const server = createCompanionMcpServer({
    backend,
    publicRoots: ["/workspace"],
    service,
    clientId: "readonly",
    capabilities: ["review", "transfer"]
  });
  const client = new Client({ name: "readonly", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const result = await client.callTool({
    name: "task",
    arguments: { cwd: "/workspace", prompt: "write" }
  });
  assert.equal(result.isError, true);
  assert.equal(
    ((result.structuredContent as { error?: { code?: string } })?.error?.code),
    "FORBIDDEN"
  );
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.match(content[0]?.type === "text" ? content[0].text ?? "" : "", /lacks required capability/);
  const hostPathTransfer = await client.callTool({
    name: "transfer",
    arguments: { cwd: "/workspace", sourcePath: "/host/secret.jsonl" }
  });
  assert.equal(hostPathTransfer.isError, true);
  assert.equal(
    ((hostPathTransfer.structuredContent as { error?: { code?: string } })?.error?.code),
    "FORBIDDEN"
  );
});

test("another authorized client can resume an explicitly shared thread but not a private one", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-shared-"));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task(request) {
      return {
        status: 0,
        threadId: request.resumeThreadId ?? "22222222-2222-4222-8222-222222222222",
        finalMessage: request.resumeThreadId ? "continued" : "started",
        stderr: "",
        touchedFiles: [],
        commandExecutions: []
      };
    },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  const shared = service.submitTask("host", { cwd: "/workspace", prompt: "start", shared: true });
  const privateJob = service.submitTask("host", { cwd: "/workspace", prompt: "private" });
  await eventually(async () => service.status("host", shared.jobId).status === "completed");
  await eventually(async () => service.status("host", privateJob.jobId).status === "completed");
  const resumed = service.resume("cc", { jobId: shared.jobId, prompt: "continue" });
  await eventually(async () => service.status("cc", resumed.jobId).status === "completed");
  assert.throws(() => service.resume("cc", { jobId: privateJob.jobId, prompt: "steal" }), /not shared/);
});

test("client roots are checked after symlink resolution and also constrain shared resume", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-client-roots-")));
  removeAfterTests(root);
  mkdirSync(path.join(root, "team-a"));
  mkdirSync(path.join(root, "team-b"));
  symlinkSync(path.join(root, "team-b"), path.join(root, "team-a", "escape"), "junction");
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task(request) {
      return { status: 0, threadId: request.resumeThreadId ?? "team-a-thread", finalMessage: "ok", stderr: "", touchedFiles: [], commandExecutions: [] };
    },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  service.configureClient("a", ["/workspace/team-a"], 1);
  service.configureClient("b", ["/workspace/team-b"], 1);
  assert.throws(
    () => service.submitTask("a", { cwd: "/workspace/team-a/escape", prompt: "escape" }),
    /outside this client's allowed roots/i
  );
  const shared = service.submitTask("a", { cwd: "/workspace/team-a", prompt: "start", shared: true });
  await eventually(async () => service.status("a", shared.jobId).status === "completed");
  assert.throws(
    () => service.resume("b", { jobId: shared.jobId, prompt: "cross-root" }),
    /outside this client's allowed roots/i
  );
});

test("a transferred thread can only resume read-only", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-transfer-resume-")));
  removeAfterTests(root);
  const requests: Array<{ readOnly?: boolean }> = [];
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task(request) {
      requests.push(request);
      return { status: 0, threadId: request.resumeThreadId ?? "unexpected", finalMessage: "ok", stderr: "", touchedFiles: [], commandExecutions: [] };
    },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const imported = store.create({
    ownerClientId: "owner",
    tool: "transfer",
    repoRoot: root,
    input: { cwd: root }
  });
  store.transition(imported.jobId, "running");
  store.transition(imported.jobId, "completed", { threadId: "transfer-thread", result: { ok: true } });
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  const resumed = service.resume("owner", { jobId: imported.jobId, prompt: "continue" });
  await eventually(async () => service.status("owner", resumed.jobId).status === "completed");
  assert.equal(requests[0]?.readOnly, true);
});

test("resuming a read-only thread with an explicit write request fails fast instead of downgrading", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-resume-escalate-")));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("must not run — the escalation must be rejected before enqueue"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const reviewJob = store.create({ ownerClientId: "owner", tool: "review", repoRoot: root, input: { cwd: root } });
  store.transition(reviewJob.jobId, "running");
  store.transition(reviewJob.jobId, "completed", { threadId: "review-thread", result: { reviewText: "ok" } });
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  assert.throws(
    () => service.resume("owner", { jobId: reviewJob.jobId, prompt: "now write files", readOnly: false }),
    /cannot escalate a read-only thread/i
  );
});

test("a running source thread cannot be resumed concurrently", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-running-resume-")));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const source = store.create({ ownerClientId: "owner", tool: "task", repoRoot: root, input: { cwd: root } });
  store.transition(source.jobId, "running");
  store.updateRuntime(source.jobId, { threadId: "thread-still-running", turnId: "turn-still-running" });
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  assert.throws(() => service.resume("owner", { jobId: source.jobId, prompt: "race" }), /still running/i);
  await service.shutdown();
});

test("cancelling a queued transfer removes its consumed upload", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-transfer-cancel-")));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const uploadStore = new UploadStore({ root: path.join(root, "uploads") });
  const service = new CompanionService({
    backend,
    store,
    uploadStore,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    executor: async (_job, signal) => {
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
      return { result: null };
    }
  });
  t.after(async () => service.shutdown());
  const blocker = service.submitTask("owner", { cwd: "/workspace", prompt: "block" });
  await eventually(async () => service.status("owner", blocker.jobId).status === "running");
  const upload = await uploadStore.ingest(
    "owner",
    Readable.from([`${JSON.stringify({ sessionId: "queued-transfer" })}\n`])
  );
  const transfer = await service.submitTransfer("owner", { cwd: "/workspace", uploadId: upload.uploadId });
  assert.equal(service.status("owner", transfer.jobId).status, "queued");
  assert.equal(existsSync(upload.cleanupRoot), true);
  await service.cancel("owner", transfer.jobId);
  assert.equal(existsSync(upload.cleanupRoot), false);
  await service.cancel("owner", blocker.jobId);
});

test("cancelling a running transfer aborts the backend and removes its upload", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-running-transfer-cancel-")));
  let receivedSignal: AbortSignal | undefined;
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer(request) {
      receivedSignal = request.signal;
      await new Promise<void>((resolve, reject) => {
        const fallback = setTimeout(resolve, 250);
        if (request.signal?.aborted) return reject(request.signal.reason);
        request.signal?.addEventListener("abort", () => {
          clearTimeout(fallback);
          reject(request.signal?.reason);
        }, { once: true });
      });
      return { threadId: "unexpected-timeout", stderr: "" };
    }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  const uploadStore = new UploadStore({ root: path.join(root, "uploads") });
  const service = new CompanionService({
    backend,
    store,
    uploadStore,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  t.after(async () => {
    await service.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const upload = await uploadStore.ingest(
    "owner",
    Readable.from([`${JSON.stringify({ sessionId: "running-transfer" })}\n`])
  );
  const transfer = await service.submitTransfer("owner", { cwd: "/workspace", uploadId: upload.uploadId });
  await eventually(async () => service.status("owner", transfer.jobId).status === "running");
  assert.ok(receivedSignal, "the transfer backend must receive the scheduler AbortSignal");

  await service.cancel("owner", transfer.jobId);
  await eventually(async () => service.status("owner", transfer.jobId).status === "cancelled");
  assert.equal(receivedSignal.aborted, true);
  assert.equal(existsSync(upload.cleanupRoot), false);
});

test("export_result writes an existing job result into the workspace without a rerun", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-export-")));
  removeAfterTests(root);
  let taskRuns = 0;
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() {
      taskRuns += 1;
      return { status: 0, threadId: "55555555-5555-4555-8555-555555555555", finalMessage: "# Report\nfindings", stderr: "", touchedFiles: [], commandExecutions: [] };
    },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  service.configureClient("owner", [root], 1);
  const job = service.submitTask("owner", { cwd: root, prompt: "investigate", readOnly: true });
  await eventually(async () => service.status("owner", job.jobId).status === "completed");

  const written = service.exportResult("owner", job.jobId, path.join(root, "out", "report.md"));
  assert.equal(readFileSync(written.path, "utf8"), "# Report\nfindings");
  assert.equal(written.bytes, Buffer.byteLength("# Report\nfindings"));
  assert.equal(taskRuns, 1, "export must not re-run the job");
  // A path outside the client's allowed roots is rejected by the workspace policy.
  assert.throws(() => service.exportResult("owner", job.jobId, "/etc/evil.md"), /outside|allowed root/i);

  // A client that addresses the workspace through an alias gets the written path back under
  // that alias, never the host directory it maps to.
  service.configureClient("container", ["/workspace"], 1);
  const aliased = service.submitTask("container", { cwd: "/workspace", prompt: "investigate", readOnly: true });
  await eventually(async () => service.status("container", aliased.jobId).status === "completed");
  const exported = service.exportResult("container", aliased.jobId, "/workspace/out/aliased.md");
  assert.equal(exported.path, path.join(path.resolve("/workspace"), "out", "aliased.md"));
  assert.equal(readFileSync(path.join(root, "out", "aliased.md"), "utf8"), "# Report\nfindings");
  // A failed write (here: the destination is a directory) is reported under the alias as well.
  assert.throws(
    () => service.exportResult("container", aliased.jobId, "/workspace/out"),
    (error: Error) =>
      error.message.includes(path.join(path.resolve("/workspace"), "out")) && !error.message.includes(root)
  );
});

test("a job that dies mid-turn still surfaces its last full message as partialResult", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-partial-svc-")));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task(request) {
      // Stream a full assistant message, then die before returning a result.
      request.onProgress?.({ phase: "running", message: "assistant message captured", fullText: "THE COMPLETE REPORT BODY" });
      throw new Error("codex crashed during finalize");
    },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  const job = service.submitTask("owner", { cwd: root, prompt: "write the report" });
  await eventually(async () => service.status("owner", job.jobId).status === "failed");
  const failed = service.result("owner", job.jobId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.partialResult, "THE COMPLETE REPORT BODY");
});

test("one status call blocks through progress events to terminal instead of returning early", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-status-block-"));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("custom executor is used"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  let release!: () => void;
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    // Emit a progress event while still running, then finish only once released.
    executor: async (_job, _signal, progress) => {
      progress({ phase: "running", summary: "working" });
      await new Promise<void>((resolve) => (release = resolve));
      return { result: { finalMessage: "done" } };
    }
  });
  const server = createCompanionMcpServer({
    backend, publicRoots: ["/workspace"], service, clientId: "client-a", statusHeartbeatMs: 20
  });
  const client = new Client({ name: "block-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); await service.shutdown(); store.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const submitted = await client.callTool({ name: "task", arguments: { cwd: "/workspace", prompt: "go" } });
  const jobId = String((submitted.structuredContent as { jobId: string }).jobId);
  await eventually(async () => service.status("client-a", jobId).status === "running");

  const messages: string[] = [];
  setTimeout(() => release(), 80);
  // Single status call, no waitMs: it must wait past the "working" event to the terminal state.
  const result = await client.callTool(
    { name: "status", arguments: { jobId } },
    { onprogress: (progress) => messages.push(String(progress.message)) }
  );
  assert.equal((result.structuredContent as { job: { status: string } }).job.status, "completed");
  assert.ok(messages.some((message) => /running: working/.test(message)), `events should stream as progress: ${JSON.stringify(messages)}`);
});

test("a silent status long-poll still emits liveness heartbeats on the same request", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-heartbeat-"));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("custom executor is used"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    // Executor blocks (emitting no events) so the long-poll sees only silence.
    executor: async (_job, signal) => {
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
      return { result: null };
    }
  });
  const server = createCompanionMcpServer({
    backend, publicRoots: ["/workspace"], service, clientId: "client-a", statusHeartbeatMs: 40
  });
  const client = new Client({ name: "hb-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  // Ordered teardown: fully drain the scheduler (which writes the aborted job's terminal state)
  // before closing the store, mirroring the daemon's shutdown-then-close sequence.
  t.after(async () => {
    await client.close();
    await server.close();
    await service.shutdown();
    store.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const submitted = await client.callTool({ name: "task", arguments: { cwd: "/workspace", prompt: "block" } });
  const jobId = String((submitted.structuredContent as { jobId: string }).jobId);
  await eventually(async () => service.status("client-a", jobId).status === "running");

  const messages: string[] = [];
  const result = await client.callTool(
    { name: "status", arguments: { jobId, waitMs: 300, afterSeq: 0 } },
    { onprogress: (progress) => messages.push(String(progress.message)) }
  );
  assert.equal((result.structuredContent as { job: { status: string } }).job.status, "running");
  assert.ok(messages.some((message) => /waiting: running/.test(message)), `expected a heartbeat, got ${JSON.stringify(messages)}`);
});

test("recent_jobs recovers owned job ids without leaking prompts or crossing owners", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-recent-")));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task(request) {
      return { status: 0, threadId: "44444444-4444-4444-8444-444444444444", finalMessage: `secret:${request.prompt}`, stderr: "", touchedFiles: [], commandExecutions: [] };
    },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  const mine = service.submitTask("owner", { cwd: "/workspace", prompt: "confidential prompt text" });
  const theirs = service.submitTask("intruder", { cwd: "/workspace", prompt: "other" });
  await eventually(async () => service.status("owner", mine.jobId).status === "completed");
  await eventually(async () => service.status("intruder", theirs.jobId).status === "completed");

  const recovered = service.recentJobs("owner", { cwd: "/workspace" });
  assert.equal(recovered.jobs.length, 1);
  const only = recovered.jobs[0]!;
  assert.equal(only.jobId, mine.jobId);
  assert.equal(only.kind, "task");
  assert.equal(only.status, "completed");
  assert.ok(only.createdAt && only.updatedAt);
  // Redaction: the summary must not carry prompt or result text.
  assert.doesNotMatch(JSON.stringify(recovered), /confidential|secret:/);
  // State filter excludes non-matching jobs; owner scoping hides the intruder's job.
  assert.equal(service.recentJobs("owner", { states: ["running"] }).jobs.length, 0);
  assert.equal(service.recentJobs("intruder").jobs.some((job) => job.jobId === mine.jobId), false);
});

test("status pages chatty job events instead of building an unbounded response", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-status-events-"));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  const job = store.create({ ownerClientId: "owner", tool: "task", repoRoot: root });
  for (let index = 0; index < 500; index += 1) {
    store.appendEvent(job.jobId, "working", `event ${index}`);
  }
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] })
  });
  const server = createCompanionMcpServer({ backend, publicRoots: ["/workspace"], service, clientId: "owner" });
  const client = new Client({ name: "status-event-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await service.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const first = await client.callTool({ name: "status", arguments: { jobId: job.jobId, waitMs: 0 } });
  const firstPage = first.structuredContent as { events: Array<{ seq: number }>; nextSeq: number };
  assert.equal(firstPage.events.length, 200);
  assert.equal(firstPage.nextSeq, 200);
  const second = await client.callTool({
    name: "status",
    arguments: { jobId: job.jobId, waitMs: 0, afterSeq: firstPage.nextSeq }
  });
  const secondPage = second.structuredContent as { events: Array<{ seq: number }>; nextSeq: number };
  assert.equal(secondPage.events.length, 200);
  assert.equal(secondPage.nextSeq, 400);
});

test("review-warn uses native review at MCP admission and rechecks the queued job's Codex home", async (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "companion-review-warn-")));
  removeAfterTests(root);
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "0.172.0", backend: "app-server" }; },
    async review() { return { status: 0, threadId: "review-thread", reviewText: "native review ran", stderr: "" }; },
    async task() { throw new Error("task must not execute"); },
    async transfer() { throw new Error("transfer must not execute"); }
  };
  const gate = new ReadinessGate(backend, "0.144.1", { mode: "review-warn" });
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const executionHomes: string[] = [];
  const service = new CompanionService({
    backend, store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] }),
    readinessFor: (home) => { executionHomes.push(home); return gate; }
  });
  const server = createCompanionMcpServer({
    backend, service, readiness: gate, publicRoots: [root],
    clientId: "local", profile: "local", capabilities: ["review", "write"]
  });
  const client = new Client({ name: "review-warn-test", version: "1.0.0" });
  const [transport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(transport);
  t.after(async () => { await client.close(); await server.close(); });
  for (const [name, args] of [["task", { cwd: root, prompt: "do not run", readOnly: true }], ["adversarial_review", { cwd: root }]] as const) {
    const blocked = await client.callTool({ name, arguments: args });
    assert.equal(blocked.isError, true);
    assert.equal((blocked.structuredContent as { error: { code: string } }).error.code, "CODEX_INCOMPATIBLE");
  }
  const setup = await client.callTool({ name: "setup", arguments: {} });
  assert.match((setup.structuredContent as { compatibilityWarning: string }).compatibilityWarning, /Only native read-only review/);
  assert.deepEqual(executionHomes, []);
  const review = await client.callTool({ name: "review", arguments: { cwd: root, target: { type: "uncommittedChanges" } } });
  assert.notEqual(review.isError, true);
  const jobId = (review.structuredContent as { jobId: string }).jobId;
  await eventually(async () => service.status("local", jobId).status === "completed");
  assert.deepEqual(executionHomes, ["host"]);
});

async function eventually(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
