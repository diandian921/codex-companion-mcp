import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { JobStore } from "../../src/jobs/job-store.js";
import { terminateStaleWorkers } from "../../src/jobs/stale-worker-recovery.js";
import { stopProcessTree } from "../../src/platform/process-tree.js";
import { removeAfterTests } from "../support/cleanup.js";

test("startup terminates only a verified stale worker process group before reconciling", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-stale-worker-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  const child = fork(path.join(process.cwd(), "tests/fixtures/hanging-worker.mjs"), [
    `--companion-job=${job.jobId}`
  ], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  assert.ok(child.pid);
  store.transition(job.jobId, "running", { workerPid: child.pid });
  t.after(() => {
    if (child.pid && isAlive(child.pid)) stopProcessTree(child.pid, true);
  });

  // A pid can be handed to another process once its worker is gone. Here a second job
  // records the pid of a live process that was started for some other job.
  const reassigned = store.create({ ownerClientId: "a", tool: "task", repoRoot: root });
  const bystander = fork(path.join(process.cwd(), "tests/fixtures/hanging-worker.mjs"), [
    "--companion-job=00000000-0000-4000-8000-000000000000"
  ], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  assert.ok(bystander.pid);
  store.transition(reassigned.jobId, "running", { workerPid: bystander.pid });
  t.after(() => {
    if (bystander.pid && isAlive(bystander.pid)) stopProcessTree(bystander.pid, true);
  });

  assert.deepEqual(terminateStaleWorkers(store, "hanging-worker.mjs"), [child.pid]);
  await eventually(() => !isAlive(child.pid!));
  assert.equal(isAlive(bystander.pid), true);
  assert.equal(store.reconcileInterrupted(), 2);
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
