import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { TokenAuthenticator, hashToken } from "../../src/auth/token-authenticator.js";
import type { BackendTaskRequest, BackendTaskResult, CodexBackend } from "../../src/backend/codex-backend.js";
import { CompanionError } from "../../src/errors.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { WorkspacePolicy } from "../../src/policy/workspace-policy.js";
import { createHttpGateway } from "../../src/server/http-gateway.js";
import { CompanionService } from "../../src/service/companion-service.js";

const TASKS = "io.modelcontextprotocol/tasks";
const tokens = { owner: "o".repeat(48), other: "p".repeat(48), reviewer: "q".repeat(48) };

type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string } };

// A gateway over a real service and store. Requests are raw messages of the 2026-07-28
// revision, the only one that carries the tasks extension; `tasks` says whether the request
// declares it, as a client does for a call it is able to follow as a task. The store's clock
// is the test's, so what a task reports about time can be told apart.
async function gateway(t: TestContext, task: (request: BackendTaskRequest) => Promise<BackendTaskResult>) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-native-tasks-")));
  const clock = { now: Date.parse("2026-11-01T00:00:00.000Z") };
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    task,
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"), { now: () => clock.now });
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: [root] })
  });
  const listener = createHttpGateway({
    authenticator: new TokenAuthenticator([
      { clientId: "owner", tokenHash: hashToken(tokens.owner), enabled: true, capabilities: ["review", "write"] },
      { clientId: "other", tokenHash: hashToken(tokens.other), enabled: true, capabilities: ["review", "write"] },
      { clientId: "reviewer", tokenHash: hashToken(tokens.reviewer), enabled: true, capabilities: ["review"] }
    ]),
    createServer: (client) => createCompanionMcpServer({
      backend,
      publicRoots: [root],
      service,
      clientId: client.clientId,
      capabilities: client.capabilities ?? []
    })
  }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  t.after(async () => {
    listener.closeAllConnections();
    listener.close();
    await service.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;

  async function call(
    token: string,
    method: string,
    params: Record<string, unknown>,
    options: { tasks: boolean } = { tasks: true }
  ): Promise<Rpc> {
    const name = params.name ?? params.taskId;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof name === "string" ? { "mcp-name": name } : {})
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "tasks-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": options.tasks ? { extensions: { [TASKS]: {} } } : {}
          }
        }
      })
    });
    const text = await response.text();
    const payload = (response.headers.get("content-type") ?? "").includes("text/event-stream")
      ? text.split(/\r?\n/).filter((line) => line.startsWith("data:")).at(-1)!.slice(5)
      : text;
    return JSON.parse(payload) as Rpc;
  }

  const startTask = (token: string, options?: { tasks: boolean }) =>
    call(token, "tools/call", { name: "task", arguments: { cwd: root, prompt: "investigate", readOnly: true } }, options);
  const getTask = async (token: string, taskId: string) => (await call(token, "tasks/get", { taskId })).result ?? {};
  const cancelTask = (token: string, taskId: string) => call(token, "tasks/cancel", { taskId });
  async function settled(taskId: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const task = await getTask(tokens.owner, taskId);
      if (task.status !== "working") return task;
      if (Date.now() > deadline) throw new Error("task is still working");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return { root, store, clock, backend, service, call, startTask, getTask, cancelTask, settled };
}

test("a job tool answers a task-capable request with a task that leads to the result", async (t) => {
  let release!: () => void;
  let progressReported!: () => void;
  const reported = new Promise<void>((resolve) => (progressReported = resolve));
  const { store, clock, call, startTask, getTask, settled } = await gateway(t, async (request) => {
    // Ten minutes into the run Codex reports what it is doing.
    clock.now += 10 * 60_000;
    request.onProgress?.({ phase: "running", message: "editing files" });
    progressReported();
    await new Promise<void>((resolve) => {
      release = resolve;
      // Let the service shut down at once if the test ends before it releases the run.
      request.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return { status: 0, threadId: "77777777-7777-4777-8777-777777777777", finalMessage: "done by codex", stderr: "", touchedFiles: [], commandExecutions: [] };
  });

  const started = (await startTask(tokens.owner)).result ?? {};
  const taskId = String(started.taskId);
  assert.match(taskId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(started.resultType, "task");
  assert.equal(started.status, "working");
  assert.equal(typeof started.pollIntervalMs, "number");
  assert.equal(started.createdAt, "2026-11-01T00:00:00.000Z");
  // The task is the job: a client without task support would be handed the same id as `jobId`.
  assert.equal((started.structuredContent as { jobId?: string }).jobId, taskId);

  await reported;
  // While it runs, the task carries the job's latest progress note and when that was written.
  assert.deepEqual(await getTask(tokens.owner, taskId), {
    ...(await getTask(tokens.owner, taskId)),
    resultType: "complete",
    taskId,
    status: "working",
    statusMessage: "running: editing files",
    lastUpdatedAt: "2026-11-01T00:10:00.000Z",
    ttlMs: null
  });
  assert.equal((await getTask(tokens.owner, taskId)).result, undefined);

  // A task id is no credential: another client, like an unknown id, gets "no such task".
  assert.equal((await call(tokens.other, "tasks/get", { taskId })).error?.code, -32602);
  assert.equal((await call(tokens.owner, "tasks/get", { taskId: "00000000-0000-4000-8000-000000000000" })).error?.code, -32602);

  release();
  const done = await settled(taskId);
  assert.equal(done.status, "completed");
  // The outcome is what the `result` tool returns for the job.
  const outcome = done.result as { isError?: boolean; structuredContent: { status: string; result: { finalMessage: string } } };
  assert.equal(outcome.isError ?? false, false);
  assert.deepEqual(
    { status: outcome.structuredContent.status, finalMessage: outcome.structuredContent.result.finalMessage },
    { status: "completed", finalMessage: "done by codex" }
  );
  // A client may check that outcome against the output schema of the tool it called.
  const listed = (await call(tokens.owner, "tools/list", {})).result as { tools: Array<{ name: string; outputSchema: { properties: object } }> };
  const declared = Object.keys(listed.tools.find((tool) => tool.name === "task")!.outputSchema.properties);
  assert.deepEqual(Object.keys(outcome.structuredContent).filter((key) => !declared.includes(key)), []);
  // Once finished, the task says how long its result is kept, counted from its creation: the
  // ten minutes it ran plus the seven days a result is retained.
  assert.equal(done.ttlMs, 10 * 60_000 + 7 * 24 * 60 * 60_000);

  // Past that time the result is gone. The task still answers, as the `result` tool does: with
  // an error outcome saying so, not with a protocol failure the client would keep retrying.
  store.pruneExpiredResults(new Date(clock.now + 8 * 24 * 60 * 60_000));
  const expired = await getTask(tokens.owner, taskId);
  assert.equal(expired.status, "completed");
  const gone = expired.result as { isError?: boolean; structuredContent: { error: { code: string } } };
  assert.deepEqual({ isError: gone.isError, code: gone.structuredContent.error.code }, { isError: true, code: "JOB_NOT_TERMINAL" });
});

test("a request that cannot follow a task, or may not start the job, gets no task", async (t) => {
  const { root, store, backend, service, call, startTask } = await gateway(t, async () => ({
    status: 0, threadId: "88888888-8888-4888-8888-888888888888", finalMessage: "ok", stderr: "", touchedFiles: [], commandExecutions: []
  }));

  // Not declaring the extension: the job id, as before.
  const plain = (await startTask(tokens.owner, { tasks: false })).result ?? {};
  assert.equal(plain.resultType, "complete");
  assert.equal(plain.taskId, undefined);
  assert.match(String((plain.structuredContent as { jobId?: string }).jobId), /^[0-9a-f-]{36}$/);

  // Declaring it without the capability to write: refused before any job exists.
  const refused = (await startTask(tokens.reviewer)).result ?? {};
  assert.deepEqual(
    { isError: refused.isError, taskId: refused.taskId, code: (refused.structuredContent as { error: { code: string } }).error.code },
    { isError: true, taskId: undefined, code: "FORBIDDEN" }
  );
  assert.deepEqual(store.recentByOwner("reviewer"), []);
  // What that client may start is followed the same way: every tool that starts a job answers
  // with a task.
  const review = (await call(tokens.reviewer, "tools/call", { name: "adversarial_review", arguments: { cwd: root } })).result ?? {};
  assert.deepEqual({ resultType: review.resultType, status: review.status }, { resultType: "task", status: "working" });

  // A client of an earlier revision states its capabilities once, for the whole connection.
  // Naming the extension there does not make any single call able to follow a task.
  const server = createCompanionMcpServer({ backend, publicRoots: [root], service, clientId: "owner", capabilities: ["review", "write"] });
  const client = new Client({ name: "earlier-revision", version: "1.0.0" }, { capabilities: { extensions: { [TASKS]: {} } } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const earlier = await client.callTool({ name: "task", arguments: { cwd: root, prompt: "investigate", readOnly: true } }) as Record<string, unknown>;
  assert.deepEqual(
    { taskId: earlier.taskId, hasJobId: typeof (earlier.structuredContent as { jobId?: string }).jobId === "string" },
    { taskId: undefined, hasJobId: true }
  );
});

test("a task tells a Codex failure, a cancellation and an interrupted run apart", async (t) => {
  let mode: "fail" | "hang" = "fail";
  const { root, store, startTask, getTask, cancelTask, settled } = await gateway(t, async (request) => {
    if (mode === "fail") throw new CompanionError("CODEX_UNAVAILABLE", "Codex turn failed.");
    await new Promise<never>((_resolve, reject) => {
      request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    throw new Error("unreachable");
  });

  // Codex failing is the tool's own outcome: the task completes, and its result is an error.
  const failed = await settled(String(((await startTask(tokens.owner)).result ?? {}).taskId));
  assert.equal(failed.status, "completed");
  const failure = failed.result as { isError?: boolean; structuredContent: { status: string; errorCode: string } };
  assert.deepEqual(
    { isError: failure.isError, status: failure.structuredContent.status, errorCode: failure.structuredContent.errorCode },
    { isError: true, status: "failed", errorCode: "CODEX_UNAVAILABLE" }
  );

  // Only the owner can cancel: another client's attempt is "no such task" and changes nothing.
  mode = "hang";
  const running = String(((await startTask(tokens.owner)).result ?? {}).taskId);
  assert.equal((await cancelTask(tokens.other, running)).error?.code, -32602);
  assert.equal((await getTask(tokens.owner, running)).status, "working");
  // Cancelling the task cancels the job.
  const cancel = await cancelTask(tokens.owner, running);
  assert.equal(cancel.error, undefined);
  assert.equal(cancel.result?.resultType, "complete");
  const cancelled = await settled(running);
  assert.equal(cancelled.status, "cancelled");
  assert.match(String(cancelled.statusMessage), /cancel/i);

  // A run the daemon lost on restart never produced an outcome: that task has failed. What
  // Codex had written by then is still there, and the task says where to find it.
  const lost = store.create({ ownerClientId: "owner", tool: "task", repoRoot: root, input: { cwd: root, prompt: "x" } });
  store.transition(lost.jobId, "running");
  store.setPartialResult(lost.jobId, "half an answer");
  store.reconcileInterrupted();
  const interrupted = await settled(lost.jobId);
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.result, undefined);
  const error = interrupted.error as { code: number; message: string };
  assert.equal(error.code, -32603);
  assert.match(error.message, /restart/i);
  assert.ok(error.message.includes(lost.jobId) && /`result`/.test(error.message), error.message);

  // A finished task stays what it is: cancelling it afterwards is accepted and changes nothing.
  assert.equal((await cancelTask(tokens.owner, lost.jobId)).error, undefined);
  assert.equal((await getTask(tokens.owner, lost.jobId)).status, "failed");
});
