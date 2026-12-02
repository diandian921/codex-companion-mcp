import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import type { ClientProfile } from "../../src/auth/token-authenticator.js";
import type { BackendTaskRequest, CodexBackend } from "../../src/backend/codex-backend.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { WorkspacePolicy } from "../../src/policy/workspace-policy.js";
import { startDaemon } from "../../src/server/main.js";
import { generateClientToken } from "../../src/server/token-cli.js";
import { CompanionService } from "../../src/service/companion-service.js";
import { UploadStore } from "../../src/transfer/upload-store.js";
import { removeAfterTests } from "../support/cleanup.js";

type ToolAnswer = { isError?: boolean; structuredContent: Record<string, unknown> };

// A host with a workspace that sandboxed clients see as /workspace, and a directory next to it
// that no workspace root leads to. The backend records what it is asked to run.
function host(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-profiles-")));
  removeAfterTests(base);
  const workspace = path.join(base, "workspace");
  const elsewhere = path.join(base, "elsewhere");
  for (const directory of [path.join(workspace, "project"), path.join(elsewhere, "project", "sub"), path.join(elsewhere, "other")]) {
    mkdirSync(directory, { recursive: true });
  }
  const runs: BackendTaskRequest[] = [];
  // Every request the backend receives, by kind, with the Codex home it names.
  const requests: Array<{ kind: string; codexHome: string | undefined }> = [];
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review(request) {
      requests.push({ kind: "review", codexHome: request.codexHome });
      return { status: 0, threadId: "00000000-0000-4000-8000-0000000000aa", reviewText: "fine", stderr: "" };
    },
    async task(request) {
      requests.push({ kind: "task", codexHome: request.codexHome });
      runs.push(request);
      return {
        status: 0, threadId: request.resumeThreadId ?? `00000000-0000-4000-8000-00000000000${runs.length}`,
        finalMessage: "done", stderr: "", touchedFiles: [], commandExecutions: []
      };
    },
    async transfer(request) {
      requests.push({ kind: "transfer", codexHome: request.codexHome });
      return { threadId: "00000000-0000-4000-8000-0000000000bb", stderr: "" };
    }
  };
  const store = new JobStore(path.join(base, "jobs.sqlite3"));
  const transcripts = path.join(base, "transcripts");
  mkdirSync(transcripts);
  const newService = () => new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: workspace, clientRoots: ["/workspace"] }),
    uploadStore: new UploadStore({ root: path.join(base, "uploads") }),
    transcriptRoot: transcripts
  });
  const service = newService();
  const services = [service];
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await Promise.all(services.map((each) => each.shutdown()));
    store.close();
  });

  // The tools as one client sees them.
  async function connect(clientId: string, profile: ClientProfile, roots: string[]) {
    const server = createCompanionMcpServer({
      backend, service, clientId, profile, publicRoots: roots, capabilities: ["review", "write"]
    });
    const client = new Client({ name: "profiles-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    return async (name: string, args: Record<string, unknown> = {}) =>
      await client.callTool({ name, arguments: args }) as ToolAnswer;
  }
  async function finished(owner: string, jobId: string, from = service) {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const job = from.status(owner, jobId);
      if (job.status !== "queued" && job.status !== "running") return job;
      if (Date.now() > deadline) throw new Error("job is still running");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return {
    workspace, elsewhere, runs, requests, transcripts, store, service, connect, finished,
    restarted() {
      const next = newService();
      services.push(next);
      return next;
    }
  };
}

const errorCode = (answer: ToolAnswer) => (answer.structuredContent.error as { code?: string } | undefined)?.code;

test("a local client works in host directories as they are, with the host's own Codex", async (t) => {
  const { elsewhere, runs, connect, finished } = host(t);
  const tool = await connect("mine", "local", []);

  const setup = (await tool("setup")).structuredContent;
  assert.deepEqual({ profile: setup.profile, allowedRoots: setup.allowedRoots }, { profile: "local", allowedRoots: [] });

  // A directory no workspace root leads to.
  const cwd = path.join(elsewhere, "project");
  const started = await tool("task", { cwd, prompt: "look around", readOnly: true });
  assert.equal(started.isError ?? false, false);
  const jobId = String(started.structuredContent.jobId);
  assert.equal((await finished("mine", jobId)).status, "completed");
  assert.deepEqual({ cwd: runs[0]?.cwd, codexHome: runs[0]?.codexHome }, { cwd, codexHome: "host" });

  // What it is told about a path is the host path too.
  const target = path.join(cwd, "result.md");
  const exported = await tool("export_result", { jobId, path: target });
  assert.equal(exported.isError ?? false, false);
  assert.equal(exported.structuredContent.path, target);
  assert.equal(existsSync(target), true);
});

test("a sandboxed client stays inside its roots and gets the isolated Codex home", async (t) => {
  const { workspace, elsewhere, runs, connect, finished } = host(t);
  const tool = await connect("container", "sandboxed", ["/workspace"]);

  const setup = (await tool("setup")).structuredContent;
  assert.deepEqual(
    { profile: setup.profile, allowedRoots: setup.allowedRoots },
    { profile: "sandboxed", allowedRoots: ["/workspace"] }
  );

  // The same host directory a local client may use is out of its reach.
  const refused = await tool("task", { cwd: path.join(elsewhere, "project"), prompt: "look around", readOnly: true });
  assert.deepEqual({ isError: refused.isError, code: errorCode(refused) }, { isError: true, code: "PATH_OUTSIDE_ROOT" });
  assert.equal(runs.length, 0);

  const started = await tool("task", { cwd: "/workspace/project", prompt: "look around", readOnly: true });
  assert.equal((await finished("container", String(started.structuredContent.jobId))).status, "completed");
  assert.equal(runs[0]?.cwd, path.join(workspace, "project"));
  // Its run names no Codex home, which leaves it with the isolated one.
  assert.equal("codexHome" in runs[0]!, false);
});

test("every kind of job a local client starts runs with the host's Codex home", async (t) => {
  const { elsewhere, requests, transcripts, service, finished } = host(t);
  service.configureClient("mine", [], 1, "local");
  service.configureClient("container", ["/workspace"], 1, "sandboxed");
  const cwd = path.join(elsewhere, "project");
  const transcript = path.join(transcripts, "session.jsonl");
  writeFileSync(transcript, '{"type":"user","sessionId":"77777777-7777-4777-8777-777777777777"}\n');

  const jobs = [
    service.submitReview("mine", { cwd, target: { type: "uncommittedChanges" } }),
    service.submitAdversarialReview("mine", { cwd }),
    service.submitTask("mine", { cwd, prompt: "x", readOnly: true }),
    service.claimStopGate("mine", { cwd, sessionKey: "a".repeat(64), fingerprint: "b".repeat(64), prompt: "gate" }).job,
    await service.submitTransfer("mine", { cwd, sourcePath: transcript })
  ];
  for (const job of jobs) assert.equal((await finished("mine", job.jobId)).status, "completed", job.tool);
  assert.deepEqual(
    requests.map((request) => `${request.kind}:${request.codexHome}`).sort(),
    ["review:host", "task:host", "task:host", "task:host", "transfer:host"]
  );

  // The same kinds of job from a sandboxed client name no home.
  requests.length = 0;
  const review = service.submitReview("container", { cwd: "/workspace/project", target: { type: "uncommittedChanges" } });
  assert.equal((await finished("container", review.jobId)).status, "completed");
  assert.deepEqual(requests, [{ kind: "review", codexHome: undefined }]);
});

test("a local client's roots may be a whole drive or the file system root", (t) => {
  const { elsewhere, service } = host(t);
  service.configureClient("everything", [path.parse(elsewhere).root], 1, "local");
  assert.equal(service.submitTask("everything", { cwd: path.join(elsewhere, "project"), prompt: "x" }).status, "queued");
});

test("a local client that is given roots is held to them", (t) => {
  const { elsewhere, service } = host(t);
  service.configureClient("narrow", [path.join(elsewhere, "project")], 1, "local");
  assert.throws(
    () => service.submitTask("narrow", { cwd: path.join(elsewhere, "other"), prompt: "x" }),
    { code: "PATH_OUTSIDE_ROOT" }
  );
  assert.equal(service.submitTask("narrow", { cwd: path.join(elsewhere, "project", "sub"), prompt: "x" }).status, "queued");
  // A sandboxed client cannot be configured without a root: it would have no workspace at all.
  assert.throws(() => service.configureClient("rootless", [], 1, "sandboxed"), /at least one allowed root/i);
});

test("a thread is continued only under the profile it was started with", async (t) => {
  const { workspace, service, finished } = host(t);
  service.configureClient("mine", [], 1, "local");
  service.configureClient("container", ["/workspace"], 1, "sandboxed");
  // Both can reach this directory, and both threads are shared with every client.
  const cwd = path.join(workspace, "project");
  const local = service.submitTask("mine", { cwd, prompt: "start", shared: true });
  const sandboxed = service.submitTask("container", { cwd: "/workspace/project", prompt: "start", shared: true });
  await finished("mine", local.jobId);
  await finished("container", sandboxed.jobId);

  // The thread sits in one Codex home. From the other it would be run with a configuration
  // its owner was never given, or not be found.
  assert.throws(() => service.resume("container", { jobId: local.jobId, prompt: "go on" }), { code: "FORBIDDEN" });
  assert.throws(() => service.resume("mine", { jobId: sandboxed.jobId, prompt: "go on" }), { code: "FORBIDDEN" });
  assert.equal(service.resume("mine", { jobId: local.jobId, prompt: "go on" }).status, "queued");
  assert.equal(service.resume("container", { jobId: sandboxed.jobId, prompt: "go on" }).status, "queued");
});

test("a job waiting through a restart is still treated as its client's kind of job", async (t) => {
  const { elsewhere, runs, store, restarted, finished } = host(t);
  const cwd = path.join(elsewhere, "project");
  // Two jobs left queued by the daemon that stopped: one from a local client, and one that
  // claims the same host directory without being a local client's.
  const local = store.create({
    ownerClientId: "mine", tool: "task", repoRoot: cwd, input: { cwd, prompt: "resume me", codexHome: "host" }
  });
  const stray = store.create({ ownerClientId: "container", tool: "task", repoRoot: cwd, input: { cwd, prompt: "resume me" } });

  // The new daemon runs them before either client has made a request.
  const service = restarted();
  service.start();
  assert.equal((await finished("mine", local.jobId, service)).status, "completed");
  assert.deepEqual({ cwd: runs[0]?.cwd, codexHome: runs[0]?.codexHome }, { cwd, codexHome: "host" });
  const refused = await finished("container", stray.jobId, service);
  assert.deepEqual({ status: refused.status, errorCode: refused.errorCode }, { status: "failed", errorCode: "PATH_OUTSIDE_ROOT" });
  assert.equal(runs.length, 1);
});

test("the daemon gives each client what its token's profile says", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-daemon-profiles-")));
  removeAfterTests(root);
  const stateRoot = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const tokens = { mine: path.join(root, "token-mine"), container: path.join(root, "token-container") };
  generateClientToken({ clientId: "mine", stateRoot, tokenFile: tokens.mine, profile: "local", workspaceRoot: workspace });
  generateClientToken({ clientId: "container", stateRoot, tokenFile: tokens.container, allowedRoots: ["/workspace"] });

  const daemon = startDaemon({
    HOME: root,
    USERPROFILE: root,
    PATH: path.join(root, "no-binaries"),
    CODEX_COMPANION_PROJECT_ROOT: root,
    CODEX_COMPANION_STATE_ROOT: stateRoot,
    CODEX_COMPANION_WORKSPACE: workspace,
    CODEX_COMPANION_PUBLIC_ROOTS: "/workspace",
    CODEX_COMPANION_PORT: "0"
  });
  t.after(() => daemon.close());
  if (!daemon.listener.listening) await new Promise<void>((resolve) => daemon.listener.once("listening", resolve));
  const url = new URL(`http://127.0.0.1:${(daemon.listener.address() as AddressInfo).port}/mcp`);

  const setupAs = async (tokenFile: string) => {
    const client = new Client({ name: "profiles-daemon-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${readFileSync(tokenFile, "utf8").trim()}` } }
    }));
    try {
      const { profile, allowedRoots } = ((await client.callTool({ name: "setup", arguments: {} })) as ToolAnswer).structuredContent;
      return { profile, allowedRoots };
    } finally {
      await client.close();
    }
  };
  // A local client is not given the workspace roots meant for containers: it has no limit.
  assert.deepEqual(await setupAs(tokens.mine), { profile: "local", allowedRoots: [] });
  assert.deepEqual(await setupAs(tokens.container), { profile: "sandboxed", allowedRoots: ["/workspace"] });
});
