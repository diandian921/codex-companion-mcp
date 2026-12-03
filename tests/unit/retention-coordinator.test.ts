import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { ArtifactStore } from "../../src/artifacts/artifact-store.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { RetentionCoordinator } from "../../src/server/retention-coordinator.js";
import { UploadStore } from "../../src/transfer/upload-store.js";
import { removeAfterTests } from "../support/cleanup.js";

test("retention coordinator removes expired sensitive state without a daemon restart", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-retention-"));
  removeAfterTests(root);
  let now = 1_000;
  const store = new JobStore(path.join(root, "jobs.sqlite3"), {
    resultTtlMs: 10,
    now: () => now
  });
  t.after(() => store.close());
  const artifactStore = new ArtifactStore(path.join(root, "artifacts"));
  const uploadStore = new UploadStore({
    root: path.join(root, "uploads"),
    ttlMs: 10,
    now: () => now
  });
  const job = store.create({
    ownerClientId: "owner",
    tool: "task",
    repoRoot: root,
    input: { cwd: root, prompt: "sensitive prompt" }
  });
  store.transition(job.jobId, "running");
  store.appendEvent(job.jobId, "working", "sensitive progress");
  store.transition(job.jobId, "completed", { result: { finalMessage: "sensitive result" } });
  artifactStore.put(job.jobId, JSON.stringify({ finalMessage: "sensitive result" }));
  const upload = await uploadStore.ingest(
    "owner",
    Readable.from(['{"sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}\n'])
  );

  const coordinator = new RetentionCoordinator({
    store,
    artifactStore,
    uploadStore,
    intervalMs: 5
  });
  now = 1_011;
  coordinator.start();
  await eventually(() => store.get(job.jobId)?.input === undefined && !existsSync(upload.cleanupRoot));
  await coordinator.stop();

  const retainedAudit = store.get(job.jobId);
  assert.equal(retainedAudit?.status, "completed");
  assert.equal(retainedAudit?.input, undefined);
  assert.equal(retainedAudit?.result, undefined);
  assert.deepEqual(store.events(job.jobId), []);
  assert.throws(() => artifactStore.read(job.jobId), /ENOENT/);
});

async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
