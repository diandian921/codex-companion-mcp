import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import type { BackendContract, BackendTaskRequest, CodexBackend, CodexHome } from "../../src/backend/codex-backend.js";
import type { ReadinessGate } from "../../src/backend/readiness-gate.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { WorkspacePolicy } from "../../src/policy/workspace-policy.js";
import { startDaemon } from "../../src/server/main.js";
import { generateClientToken } from "../../src/server/token-cli.js";
import { CompanionService } from "../../src/service/companion-service.js";
import { UploadStore } from "../../src/transfer/upload-store.js";
import { removeAfterTests } from "../support/cleanup.js";

// A service whose backend records every task it is asked to run, and whose readiness says the
// isolated home defines the MCP servers in `defined`.
function service(t: TestContext, defined: string[] | undefined = ["docs", "search"], definedNow = defined) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-mcp-allowlist-")));
  removeAfterTests(base);
  const workspace = path.join(base, "workspace");
  mkdirSync(path.join(workspace, "project"), { recursive: true });
  const tasks: BackendTaskRequest[] = [];
  const reviews: Array<Record<string, unknown>> = [];
  const backend: CodexBackend = {
    async probe() { return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" }; },
    async review(request) {
      reviews.push(request as unknown as Record<string, unknown>);
      return { status: 0, threadId: "00000000-0000-4000-8000-0000000000aa", reviewText: "fine", stderr: "" };
    },
    async task(request) {
      tasks.push(request);
      return {
        status: 0, threadId: request.resumeThreadId ?? `00000000-0000-4000-8000-00000000000${tasks.length}`,
        finalMessage: "done", stderr: "", touchedFiles: [], commandExecutions: []
      };
    },
    async transfer() { return { threadId: "00000000-0000-4000-8000-0000000000bb", stderr: "" }; }
  };
  // What the last probe found, and what asking Codex again finds.
  const contract: BackendContract = defined ? { mcpServers: defined } : {};
  const fresh: BackendContract = definedNow ? { mcpServers: definedNow } : {};
  const readiness = {
    requireReady: async () => ({ contract }),
    probe: async ({ force }: { force?: boolean } = {}) => ({ contract: force ? fresh : contract })
  } as unknown as ReadinessGate;
  const store = new JobStore(path.join(base, "jobs.sqlite3"));
  const companion = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: workspace, clientRoots: ["/workspace"] }),
    uploadStore: new UploadStore({ root: path.join(base, "uploads") }),
    transcriptRoot: path.join(base, "transcripts"),
    readinessFor: (_home: CodexHome) => readiness
  });
  t.after(async () => {
    await companion.shutdown();
    store.close();
  });
  async function finished(owner: string, jobId: string) {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const job = companion.status(owner, jobId);
      if (job.status !== "queued" && job.status !== "running") return job;
      if (Date.now() > deadline) throw new Error("job is still running");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return { companion, tasks, reviews, finished };
}

test("only a sandboxed client's write jobs switch on the MCP servers its token names", async (t) => {
  const { companion, tasks, reviews, finished } = service(t);
  companion.configureClient("container", ["/workspace"], 2, "sandboxed", ["docs"]);
  const cwd = "/workspace/project";

  const write = companion.submitTask("container", { cwd, prompt: "fix it" });
  assert.equal((await finished("container", write.jobId)).status, "completed");
  const readOnly = companion.submitTask("container", { cwd, prompt: "look", readOnly: true });
  assert.equal((await finished("container", readOnly.jobId)).status, "completed");
  const adversarial = companion.submitAdversarialReview("container", { cwd, focus: "challenge it" });
  assert.equal((await finished("container", adversarial.jobId)).status, "completed");
  const review = companion.submitReview("container", { cwd, target: { type: "uncommittedChanges" } });
  assert.equal((await finished("container", review.jobId)).status, "completed");
  const resumed = companion.resume("container", { jobId: write.jobId, prompt: "go on" });
  assert.equal((await finished("container", resumed.jobId)).status, "completed");

  // MCP servers run on the host outside the turn's sandbox: a read-only job gets none.
  assert.deepEqual(tasks.map((task) => task.mcpServers), [["docs"], undefined, undefined, ["docs"]]);
  assert.equal("mcpServers" in reviews[0]!, false);
});

test("a local client's jobs never carry an MCP server list", async (t) => {
  const { companion, tasks, finished } = service(t);
  // Even if one reached the service, a local client's Codex is the host's own.
  companion.configureClient("mine", [], 1, "local", ["docs"]);
  const job = companion.submitTask("mine", { cwd: realpathSync.native(tmpdir()), prompt: "fix it" });
  await finished("mine", job.jobId);
  assert.equal(tasks[0]?.mcpServers, undefined);
});

test("a job naming an MCP server the isolated home does not define fails before Codex starts", async (t) => {
  const { companion, tasks, finished } = service(t);
  companion.configureClient("container", ["/workspace"], 1, "sandboxed", ["docs", "ghost"]);
  const job = await finished("container", companion.submitTask("container", { cwd: "/workspace/project", prompt: "fix it" }).jobId);
  assert.equal(job.status, "failed");
  assert.equal(job.errorCode, "CODEX_INCOMPATIBLE");
  assert.match(job.errorMessage ?? "", /does not define: ghost\./);
  assert.equal(tasks.length, 0);
});

test("a server defined since Codex was last asked is found by asking again", async (t) => {
  const { companion, tasks, finished } = service(t, ["docs"], ["docs", "fresh"]);
  companion.configureClient("container", ["/workspace"], 1, "sandboxed", ["fresh"]);
  const job = await finished("container", companion.submitTask("container", { cwd: "/workspace/project", prompt: "fix it" }).jobId);
  assert.equal(job.status, "completed");
  assert.deepEqual(tasks[0]?.mcpServers, ["fresh"]);
});

test("when Codex could not say which MCP servers are defined, the job is not stopped for it", async (t) => {
  const { companion, tasks, finished } = service(t, undefined);
  companion.configureClient("container", ["/workspace"], 1, "sandboxed", ["docs"]);
  const job = await finished("container", companion.submitTask("container", { cwd: "/workspace/project", prompt: "fix it" }).jobId);
  assert.equal(job.status, "completed");
  assert.deepEqual(tasks[0]?.mcpServers, ["docs"]);
});

test("the daemon gives a client the MCP servers its token names, and setup says which", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-daemon-mcp-")));
  removeAfterTests(root);
  const stateRoot = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const tokens = { granted: path.join(root, "token-granted"), plain: path.join(root, "token-plain") };
  generateClientToken({ clientId: "granted", stateRoot, tokenFile: tokens.granted, allowedRoots: ["/workspace"], mcpServers: ["docs"] });
  generateClientToken({ clientId: "plain", stateRoot, tokenFile: tokens.plain, allowedRoots: ["/workspace"] });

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
    const client = new Client({ name: "mcp-allowlist-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${readFileSync(tokenFile, "utf8").trim()}` } }
    }));
    try {
      const answer = await client.callTool({ name: "setup", arguments: {} }) as { structuredContent: Record<string, unknown> };
      return answer.structuredContent.mcpServers;
    } finally {
      await client.close();
    }
  };
  assert.deepEqual(await setupAs(tokens.granted), ["docs"]);
  assert.equal(await setupAs(tokens.plain), undefined);
});
