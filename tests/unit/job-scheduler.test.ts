import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { JobScheduler } from "../../src/jobs/job-scheduler.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { createWorkerExecutor } from "../../src/jobs/worker-supervisor.js";
import { CompanionError } from "../../src/errors.js";

test("scheduler serializes one repo while allowing two different repos", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-scheduler-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  const scheduler = new JobScheduler(store, async (job) => {
    started.push(job.jobId);
    await new Promise<void>((resolve) => releases.set(job.jobId, resolve));
    return { result: { ok: true } };
  });

  const one = store.create({ ownerClientId: "a", tool: "review", repoRoot: "/same" });
  const two = store.create({ ownerClientId: "b", tool: "review", repoRoot: "/same" });
  const other = store.create({ ownerClientId: "c", tool: "review", repoRoot: "/other" });
  scheduler.enqueue(one.jobId);
  scheduler.enqueue(two.jobId);
  scheduler.enqueue(other.jobId);
  await eventually(() => started.length === 2);
  assert.deepEqual(new Set(started), new Set([one.jobId, other.jobId]));
  releases.get(one.jobId)?.();
  await eventually(() => started.includes(two.jobId));
  releases.get(other.jobId)?.();
  releases.get(two.jobId)?.();
  await eventually(() => store.get(two.jobId)?.status === "completed");
});

test("scheduler serializes jobs that resume the same thread across different repos", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-thread-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  const scheduler = new JobScheduler(store, async (job) => {
    started.push(job.jobId);
    await new Promise<void>((resolve) => releases.set(job.jobId, resolve));
    return { result: { ok: true } };
  });
  const input = { resumeThreadId: "shared-thread" };
  const one = store.create({ ownerClientId: "a", tool: "resume", repoRoot: "/one", input });
  const two = store.create({ ownerClientId: "b", tool: "resume", repoRoot: "/two", input });
  scheduler.enqueue(one.jobId);
  scheduler.enqueue(two.jobId);
  await eventually(() => started.length === 1);
  assert.equal(started[0], one.jobId);
  releases.get(one.jobId)?.();
  await eventually(() => started.length === 2);
  releases.get(two.jobId)?.();
  await eventually(() => store.get(two.jobId)?.status === "completed");
});

test("scheduler honors a token-specific active job limit", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-client-limit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const scheduler = new JobScheduler(store, async (job) => {
    started.push(job.jobId);
    await new Promise<void>((resolve) => releases.set(job.jobId, resolve));
    return { result: null };
  });
  scheduler.setClientLimit("host", 2);
  const one = store.create({ ownerClientId: "host", tool: "task", repoRoot: "/one" });
  const two = store.create({ ownerClientId: "host", tool: "task", repoRoot: "/two" });
  scheduler.enqueue(one.jobId);
  scheduler.enqueue(two.jobId);
  await eventually(() => started.length === 2);
  releases.get(one.jobId)?.();
  releases.get(two.jobId)?.();
});

test("scheduler globally serializes transfer attribution across different repos", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-transfer-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const scheduler = new JobScheduler(store, async (job) => {
    started.push(job.jobId);
    await new Promise<void>((resolve) => releases.set(job.jobId, resolve));
    return { result: { ok: true } };
  });
  const one = store.create({ ownerClientId: "a", tool: "transfer", repoRoot: "/one" });
  const two = store.create({ ownerClientId: "b", tool: "transfer", repoRoot: "/two" });
  scheduler.enqueue(one.jobId);
  scheduler.enqueue(two.jobId);
  await eventually(() => started.length === 1);
  releases.get(one.jobId)?.();
  await eventually(() => started.length === 2);
  releases.get(two.jobId)?.();
  await eventually(() => store.get(two.jobId)?.status === "completed");
});

test("transfer is a global barrier against ordinary Codex jobs", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-transfer-barrier-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const scheduler = new JobScheduler(store, async (job) => {
    started.push(job.jobId);
    await new Promise<void>((resolve) => releases.set(job.jobId, resolve));
    return { result: null };
  });
  const transfer = store.create({ ownerClientId: "a", tool: "transfer", repoRoot: "/transfer" });
  const task = store.create({ ownerClientId: "b", tool: "task", repoRoot: "/task" });
  scheduler.enqueue(transfer.jobId);
  scheduler.enqueue(task.jobId);
  await eventually(() => started.length === 1);
  assert.deepEqual(started, [transfer.jobId]);
  releases.get(transfer.jobId)?.();
  await eventually(() => started.length === 2);
  releases.get(task.jobId)?.();
  await eventually(() => store.get(task.jobId)?.status === "completed");

  const taskFirst = store.create({ ownerClientId: "c", tool: "task", repoRoot: "/task-first" });
  const transferSecond = store.create({ ownerClientId: "d", tool: "transfer", repoRoot: "/transfer-second" });
  const laterTask = store.create({ ownerClientId: "e", tool: "task", repoRoot: "/later-task" });
  scheduler.enqueue(taskFirst.jobId);
  scheduler.enqueue(transferSecond.jobId);
  scheduler.enqueue(laterTask.jobId);
  await eventually(() => started.includes(taskFirst.jobId));
  assert.equal(started.includes(transferSecond.jobId), false);
  assert.equal(started.includes(laterTask.jobId), false);
  releases.get(taskFirst.jobId)?.();
  await eventually(() => started.includes(transferSecond.jobId));
  assert.equal(started.includes(laterTask.jobId), false);
  releases.get(transferSecond.jobId)?.();
  await eventually(() => started.includes(laterTask.jobId));
  releases.get(laterTask.jobId)?.();
});

test("cancel is idempotent for queued and running jobs", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-cancel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const scheduler = new JobScheduler(store, async (_job, signal) => {
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    );
    return { result: null };
  });
  const running = store.create({ ownerClientId: "a", tool: "task", repoRoot: "/one" });
  const queued = store.create({ ownerClientId: "b", tool: "task", repoRoot: "/one" });
  scheduler.enqueue(running.jobId);
  scheduler.enqueue(queued.jobId);
  await eventually(() => store.get(running.jobId)?.status === "running");
  assert.equal(scheduler.cancel(queued.jobId), "cancelled");
  assert.equal(scheduler.cancel(queued.jobId), "cancelled");
  assert.equal(scheduler.cancel(running.jobId), "cancelling");
  await eventually(() => store.get(running.jobId)?.status === "cancelled");
});

test("graceful scheduler shutdown interrupts active jobs and preserves queued jobs", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-shutdown-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const scheduler = new JobScheduler(store, async (_job, signal) => {
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    );
    return { result: null };
  });
  const running = store.create({ ownerClientId: "a", tool: "task", repoRoot: "/one" });
  const queued = store.create({ ownerClientId: "b", tool: "task", repoRoot: "/one" });
  scheduler.enqueue(running.jobId);
  scheduler.enqueue(queued.jobId);
  await eventually(() => store.get(running.jobId)?.status === "running");
  await scheduler.shutdown();
  assert.equal(store.get(running.jobId)?.status, "interrupted");
  assert.equal(store.get(queued.jobId)?.status, "queued");
});

test("running thread and turn identifiers survive daemon shutdown", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-runtime-ids-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const scheduler = new JobScheduler(store, async (_job, signal, progress) => {
    progress({ phase: "running", summary: "turn started", threadId: "thread-live", turnId: "turn-live" });
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    );
    return { result: null };
  });
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: "/one" });
  scheduler.enqueue(job.jobId);
  await eventually(() => store.get(job.jobId)?.turnId === "turn-live");
  await scheduler.shutdown();
  assert.deepEqual(
    { threadId: store.get(job.jobId)?.threadId, turnId: store.get(job.jobId)?.turnId },
    { threadId: "thread-live", turnId: "turn-live" }
  );
});

test("worker cancellation terminates the detached worker process group", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-worker-cancel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const scheduler = new JobScheduler(
    store,
    createWorkerExecutor({
      workerEntry: path.join(process.cwd(), "tests/fixtures/hanging-worker.mjs"),
      backend: {
        projectRoot: process.cwd(),
        probeCwd: root,
        hostCodexHome: root,
        runtimeCodexHome: path.join(root, "runtime"),
        runtimeHome: path.join(root, "home")
      },
      killGraceMs: 50
    })
  );
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  scheduler.enqueue(job.jobId);
  await eventually(() => store.events(job.jobId).some((event) => event.summary.startsWith("pid:")));
  const pidEvent = store.events(job.jobId).find((event) => event.summary.startsWith("pid:"));
  const pid = Number(pidEvent?.summary.slice(4));
  assert.equal(scheduler.cancel(job.jobId), "cancelling");
  await eventually(() => store.get(job.jobId)?.status === "cancelled");
  await eventually(() => !isAlive(pid));
});

test("worker IPC preserves a coded backend failure in durable Job state", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-worker-error-code-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const scheduler = new JobScheduler(store, createWorkerExecutor({
    workerEntry: path.join(process.cwd(), "tests/fixtures/coded-error-worker.mjs"),
    backend: {
      projectRoot: process.cwd(), probeCwd: root, hostCodexHome: root,
      runtimeCodexHome: path.join(root, "runtime"), runtimeHome: path.join(root, "home")
    }
  }));
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  scheduler.enqueue(job.jobId);
  // Worker startup competes with other subprocess-heavy suites in the full test run. The
  // assertion still requires the coded failure to reach durable state; only its scheduling
  // allowance is wider than the generic in-process scheduler timeout.
  await eventually(() => store.get(job.jobId)?.status === "failed", 10_000);
  assert.equal(store.get(job.jobId)?.errorCode, "CODEX_UNAVAILABLE");
});

test("worker IPC delivers a multi-megabyte result intact instead of dropping it on disconnect", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-worker-large-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  // The worker executor strips env to a whitelist, so the fixture uses its 20 MB default.
  const bytes = 20_000_000;
  const scheduler = new JobScheduler(store, createWorkerExecutor({
    workerEntry: path.join(process.cwd(), "tests/fixtures/large-result-worker.mjs"),
    backend: {
      projectRoot: process.cwd(), probeCwd: root, hostCodexHome: root,
      runtimeCodexHome: path.join(root, "runtime"), runtimeHome: path.join(root, "home")
    }
  }));
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  scheduler.enqueue(job.jobId);
  // Serializing 20 MB through IPC and SQLite can exceed the short scheduler-unit timeout when
  // the Node test runner executes CPU/disk-heavy suites in parallel. Wait for the durable terminal
  // state before allowing test teardown to close the database.
  await eventually(() => store.get(job.jobId)?.status === "completed", 15_000);
  const result = store.get(job.jobId)?.result as { finalMessage?: string } | undefined;
  assert.equal(result?.finalMessage?.length, bytes);
});

test("worker environment forwards proxy settings but no other daemon variable", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-worker-env-"));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const proxy = {
    HTTPS_PROXY: "http://proxy.invalid:3128",
    HTTP_PROXY: "http://proxy.invalid:3128",
    ALL_PROXY: "socks5://proxy.invalid:1080",
    NO_PROXY: "localhost,127.0.0.1"
  };
  // Tools read either spelling. Windows environment names are case-insensitive, so the
  // lower-case names are a separate case only elsewhere.
  if (process.platform !== "win32") {
    Object.assign(proxy, {
      https_proxy: "http://lower.invalid:3128",
      http_proxy: "http://lower.invalid:3128",
      all_proxy: "socks5://lower.invalid:1080",
      no_proxy: "lower.invalid"
    });
  }
  const applied = { ...proxy, COMPANION_TEST_SECRET: "must-not-reach-the-worker" };
  const previous = Object.fromEntries(Object.keys(applied).map((key) => [key, process.env[key]]));
  Object.assign(process.env, applied);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const scheduler = new JobScheduler(store, createWorkerExecutor({
    workerEntry: path.join(process.cwd(), "tests/fixtures/env-echo-worker.mjs"),
    backend: {
      projectRoot: process.cwd(), probeCwd: root, hostCodexHome: root,
      runtimeCodexHome: path.join(root, "runtime"), runtimeHome: path.join(root, "home")
    }
  }));
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  scheduler.enqueue(job.jobId);
  await eventually(() => store.get(job.jobId)?.status === "completed", 10_000);
  assert.deepEqual((store.get(job.jobId)?.result as { env?: unknown } | undefined)?.env, proxy);
});

test("scheduler reports backend execution failures so readiness can be invalidated", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-readiness-invalidate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const failures: unknown[] = [];
  const scheduler = new JobScheduler(
    store,
    async () => { throw new CompanionError("CODEX_UNAUTHENTICATED", "login expired"); },
    { onExecutionError: (error) => failures.push(error) }
  );
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  scheduler.enqueue(job.jobId);
  await eventually(() => store.get(job.jobId)?.status === "failed");
  assert.equal(failures.length, 1);
  assert.equal(store.get(job.jobId)?.errorCode, "CODEX_UNAUTHENTICATED");
});

async function eventually(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
