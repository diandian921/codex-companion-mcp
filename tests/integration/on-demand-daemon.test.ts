import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { JobStore } from "../../src/jobs/job-store.js";
import { stopProcessTree } from "../../src/platform/process-tree.js";
import { revokeClientToken } from "../../src/server/client-tokens.js";
import { DaemonLock } from "../../src/server/daemon-lock.js";
import { startDaemon } from "../../src/server/main.js";
import { removeAfterTests } from "../support/cleanup.js";

const IDLE_MS = 300;

// A state root and workspace of their own, and a project root whose worker never finishes.
function host(t: TestContext, options: { idleExit?: boolean; idleMs?: number } = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-on-demand-")));
  removeAfterTests(root);
  const workspace = path.join(root, "workspace");
  const projectRoot = path.join(root, "project");
  mkdirSync(workspace);
  mkdirSync(path.join(projectRoot, "dist", "jobs"), { recursive: true });
  copyFileSync(path.join(process.cwd(), "tests", "fixtures", "hanging-worker.mjs"), path.join(projectRoot, "dist", "jobs", "worker-main.js"));
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  const stateRoot = path.join(root, "state");
  const tokenFile = path.join(root, "config", "local-token");
  const env = {
    HOME: root,
    USERPROFILE: root,
    PATH: path.join(root, "no-binaries"),
    CODEX_COMPANION_PROJECT_ROOT: projectRoot,
    CODEX_COMPANION_STATE_ROOT: stateRoot,
    CODEX_COMPANION_WORKSPACE: workspace,
    CODEX_COMPANION_PUBLIC_ROOTS: "/workspace",
    CODEX_COMPANION_PORT: "0",
    CODEX_COMPANION_CANCEL_GRACE_MS: "100",
    ...(options.idleExit === false ? {} : { CODEX_COMPANION_IDLE_EXIT_MS: String(options.idleMs ?? IDLE_MS) }),
    CODEX_COMPANION_LOCAL_TOKEN_FILE: tokenFile
  };

  async function start() {
    let exited!: () => void;
    const idleExit = new Promise<void>((resolve) => (exited = resolve));
    const daemon = startDaemon(env, { onIdleExit: () => exited() });
    t.after(() => daemon.close());
    if (!daemon.listener.listening) await new Promise<void>((resolve) => daemon.listener.once("listening", resolve));
    const port = (daemon.listener.address() as AddressInfo).port;
    return { daemon, port, idleExit };
  }
  // Whether the daemon has exited within `ms`.
  const exitedWithin = (idleExit: Promise<void>, ms: number) => Promise.race([
    idleExit.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))
  ]);
  return { root, workspace, stateRoot, tokenFile, start, exitedWithin };
}

test("a daemon started on demand exits once it has been idle, and frees its state root", async (t) => {
  const { stateRoot, start, exitedWithin } = host(t);
  const { daemon, idleExit } = await start();
  assert.equal(await exitedWithin(idleExit, 5_000), true);
  assert.equal(daemon.listener.listening, false);
  DaemonLock.acquire(stateRoot).release();
});

test("health checks do not keep it running", async (t) => {
  // Long enough that a first connection, which can take seconds on a busy machine, arrives
  // before the limit; health checks then follow every 100 ms on the same connection.
  const { start, exitedWithin } = host(t, { idleMs: 4_000 });
  const { port, idleExit } = await start();
  // Someone watching whether the daemon is up is not work for it.
  let watching = true;
  const watch = (async () => {
    while (watching) {
      await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  const exited = await exitedWithin(idleExit, 15_000);
  watching = false;
  await watch;
  assert.equal(exited, true);
});

test("an open request keeps it running", async (t) => {
  // A first connection to a new port can take a second or more on a busy machine; the limit
  // leaves room for it to arrive before the daemon would go idle.
  const idleMs = 2_000;
  const { tokenFile, start, exitedWithin } = host(t, { idleMs });
  const { daemon, port, idleExit } = await start();
  const received = new Promise((resolve) => daemon.listener.once("request", resolve));
  // A request whose body has not all arrived yet stays open, as a long wait for a job does.
  const open = request({
    host: "127.0.0.1", port, path: "/mcp", method: "POST",
    headers: { authorization: `Bearer ${readFileSync(tokenFile, "utf8").trim()}`, "content-type": "application/json", "content-length": "1000" }
  });
  open.on("error", () => undefined);
  open.flushHeaders();
  open.write("{");
  await received;
  assert.equal(await exitedWithin(idleExit, idleMs * 2), false);
  // Closing waits for open connections, so look at whether the daemon still takes new ones: it
  // stops at once when it decides to exit.
  assert.equal(daemon.listener.listening, true);
  open.destroy();
  assert.equal(await exitedWithin(idleExit, idleMs * 4), true);
});

test("a running job keeps it running", async (t) => {
  const { workspace, stateRoot, start, exitedWithin } = host(t);
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  const job = store.create({ ownerClientId: "local", tool: "task", repoRoot: workspace, input: { cwd: workspace, prompt: "wait" } });
  store.close();

  const { idleExit } = await start();
  // The job starts a worker that never finishes on its own.
  const reader = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  t.after(() => reader.close());
  let pid: number | undefined;
  const deadline = Date.now() + 15_000;
  while (pid === undefined && Date.now() < deadline) {
    const event = reader.events(job.jobId).find((candidate) => candidate.summary.startsWith("pid:"));
    pid = event ? Number(event.summary.slice(4)) : undefined;
    if (pid === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(pid, "the worker reported its pid");
  // A daemon that decided to exit would cancel the job, and end its worker within the cancel
  // grace; well after both, the job is still running.
  await new Promise((resolve) => setTimeout(resolve, IDLE_MS * 4 + 1_500));
  assert.equal(reader.get(job.jobId)?.status, "running");
  assert.equal(isAlive(pid), true);

  // Once the job is over, the daemon is idle again.
  stopProcessTree(pid, true);
  assert.equal(await exitedWithin(idleExit, 10_000), true);
});

test("the daemon issues the host user's own token once and keeps it", async (t) => {
  const { stateRoot, tokenFile, start, exitedWithin } = host(t);
  const first = await start();
  const token = readFileSync(tokenFile, "utf8");
  assert.equal(await exitedWithin(first.idleExit, 5_000), true);

  const second = await start();
  assert.equal(readFileSync(tokenFile, "utf8"), token);
  assert.equal(await exitedWithin(second.idleExit, 5_000), true);
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  t.after(() => store.close());
  const local = store.listClients().find((record) => record.clientId === "local");
  assert.deepEqual(
    { profile: local?.profile, allowedRoots: local?.allowedRoots, capabilities: local?.capabilities },
    { profile: "local", allowedRoots: [], capabilities: ["review", "write", "transfer", "host_transfer_path"] }
  );
});

test("a revoked host user's token stays revoked when the daemon starts again", async (t) => {
  // Long enough for a first connection on a busy machine to arrive before the daemon goes idle.
  const { stateRoot, tokenFile, start, exitedWithin } = host(t, { idleMs: 5_000 });
  const first = await start();
  await first.daemon.close();
  revokeClientToken({ clientId: "local", stateRoot });
  const token = readFileSync(tokenFile, "utf8").trim();

  const second = await start();
  // Not issued again: the file still holds the revoked token, which is refused.
  assert.equal(readFileSync(tokenFile, "utf8").trim(), token);
  const refused = await fetch(`http://127.0.0.1:${second.port}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}"
  });
  assert.equal(refused.status, 401);
  // It still proves to the plugin that it is the plugin's daemon, so that the plugin can tell a
  // revoked token from a program that took the port.
  const nonce = "0123456789abcdef".repeat(2);
  const health = await (await fetch(`http://127.0.0.1:${second.port}/healthz?proof=${nonce}`)).json() as { proof?: string };
  const key = createHash("sha256").update(token, "utf8").digest("hex");
  assert.equal(health.proof, createHmac("sha256", key).update(nonce).digest("hex"));

  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  t.after(() => store.close());
  assert.equal(store.listClients().find((record) => record.clientId === "local")?.enabled, false);
  assert.equal(await exitedWithin(second.idleExit, 15_000), true);
});

test("a daemon without an idle limit, as a service manager starts it, does not exit on its own", async (t) => {
  const { start, exitedWithin } = host(t, { idleExit: false });
  const { idleExit } = await start();
  assert.equal(await exitedWithin(idleExit, IDLE_MS * 4), false);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
