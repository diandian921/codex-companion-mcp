import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { JobStore } from "../../src/jobs/job-store.js";
import { terminateStaleWorkers } from "../../src/jobs/stale-worker-recovery.js";

test("startup terminates only a verified stale worker process group before reconciling", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-stale-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  const child = fork(path.join(process.cwd(), "tests/fixtures/hanging-worker.mjs"), [
    `--companion-job=${job.jobId}`
  ], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  assert.ok(child.pid);
  store.transition(job.jobId, "running", { workerPid: child.pid });
  t.after(() => {
    if (child.pid && isAlive(child.pid)) process.kill(-child.pid, "SIGKILL");
  });

  assert.deepEqual(terminateStaleWorkers(store, "hanging-worker.mjs"), [child.pid]);
  await eventually(() => !isAlive(child.pid!));
  assert.equal(store.reconcileInterrupted(), 1);
  assert.equal(store.get(job.jobId)?.status, "interrupted");
});

async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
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
