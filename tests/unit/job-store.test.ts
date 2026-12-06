import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { DatabaseSync } from "node:sqlite";

import { JobStore } from "../../src/jobs/job-store.js";
import { ArtifactStore } from "../../src/artifacts/artifact-store.js";
import { removeAfterTests } from "../support/cleanup.js";

test("job store persists legal transitions, events, and results", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-jobs-"));
  removeAfterTests(root);
  const dbPath = path.join(root, "jobs.sqlite3");
  const store = new JobStore(dbPath);
  t.after(() => store.close());

  const job = store.create({ ownerClientId: "client-a", tool: "review", repoRoot: "/repo" });
  assert.equal(job.status, "queued");
  store.transition(job.jobId, "running", { workerPid: 123 });
  assert.equal(store.appendEvent(job.jobId, "starting", "ready").seq, 1);
  store.transition(job.jobId, "completed", { result: { reviewText: "ok" } });

  const reopened = new JobStore(dbPath);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.get(job.jobId)?.result, { reviewText: "ok" });
  assert.equal(reopened.events(job.jobId)[0]?.summary, "ready");
  assert.throws(() => reopened.transition(job.jobId, "running"), /Illegal job transition/);
  const expiresAfter = new Date(Date.now() + 8 * 24 * 60 * 60 * 1_000);
  const artifacts = new ArtifactStore(path.join(root, "artifacts"));
  artifacts.put(job.jobId, JSON.stringify({ reviewText: "ok" }));
  assert.deepEqual(reopened.expiredResultJobIds(expiresAfter), [job.jobId]);
  for (const jobId of reopened.expiredResultJobIds(expiresAfter)) artifacts.remove(jobId);
  assert.equal(reopened.pruneExpiredResults(expiresAfter), 1);
  assert.equal(reopened.get(job.jobId)?.result, undefined);
  assert.throws(() => artifacts.read(job.jobId, 0, 10), /ENOENT/);
});

test("partial result is persisted, mapped, bounded to its tail, and pruned with the result", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-partial-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"), { resultTtlMs: 1 });
  t.after(() => store.close());
  const job = store.create({ ownerClientId: "a", tool: "task", repoRoot: "/repo" });
  store.transition(job.jobId, "running");
  store.setPartialResult(job.jobId, "the last complete assistant message");
  assert.equal(store.get(job.jobId)?.partialResult, "the last complete assistant message");

  // Oversized text keeps its tail (where the final answer ends up).
  const huge = `HEAD${"x".repeat(6 * 1024 * 1024)}TAIL`;
  store.setPartialResult(job.jobId, huge);
  const stored = store.get(job.jobId)?.partialResult ?? "";
  assert.ok(Buffer.byteLength(stored) <= 5 * 1024 * 1024);
  assert.ok(stored.endsWith("TAIL"));
  assert.ok(!stored.startsWith("HEAD"));

  // A killed job surfaces its partial even though it never produced a result.
  store.transition(job.jobId, "interrupted", { errorCode: "DAEMON_RESTARTED", errorMessage: "restarted" });
  assert.ok((store.get(job.jobId)?.partialResult ?? "").endsWith("TAIL"));
  // Partial text is pruned together with the result once the TTL passes.
  assert.equal(store.pruneExpiredResults(new Date(Date.now() + 60_000)), 1);
  assert.equal(store.get(job.jobId)?.partialResult, undefined);
});

test("startup reconciliation marks running jobs interrupted and preserves queued jobs", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-reconcile-"));
  removeAfterTests(root);
  let now = 1_000;
  const store = new JobStore(path.join(root, "jobs.sqlite3"), {
    now: () => now,
    resultTtlMs: 10
  });
  t.after(() => store.close());
  const running = store.create({
    ownerClientId: "a",
    tool: "task",
    repoRoot: "/one",
    input: { cwd: "/one", prompt: "sensitive interrupted prompt" }
  });
  const queued = store.create({ ownerClientId: "a", tool: "review", repoRoot: "/two" });
  store.transition(running.jobId, "running", { workerPid: 999999 });
  store.setPartialResult(running.jobId, "sensitive interrupted partial");
  store.appendEvent(running.jobId, "working", "sensitive event details");

  assert.equal(store.reconcileInterrupted(), 1);
  assert.equal(store.get(running.jobId)?.status, "interrupted");
  assert.equal(store.get(queued.jobId)?.status, "queued");
  assert.deepEqual(store.listQueued().map((job) => job.jobId), [queued.jobId]);

  now = 1_011;
  assert.deepEqual(store.expiredResultJobIds(), [running.jobId]);
  assert.equal(store.pruneExpiredResults(), 1);
  const redacted = store.get(running.jobId);
  assert.equal(redacted?.input, undefined);
  assert.equal(redacted?.partialResult, undefined);
  assert.deepEqual(store.events(running.jobId), []);
});

test("client records persist allowed roots, per-client concurrency and the profile", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-client-policy-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  store.upsertClient({
    clientId: "cc",
    tokenHash: "a".repeat(64),
    enabled: true,
    capabilities: ["review"],
    allowedRoots: ["/workspace/team"],
    maxActiveJobs: 2
  });
  assert.deepEqual(store.listClients()[0], {
    clientId: "cc",
    tokenHash: "a".repeat(64),
    enabled: true,
    capabilities: ["review"],
    allowedRoots: ["/workspace/team"],
    maxActiveJobs: 2,
    // A record written without a profile is a sandboxed client.
    profile: "sandboxed"
  });

  store.upsertClient({ clientId: "mine", tokenHash: "b".repeat(64), enabled: true, allowedRoots: [], profile: "local" });
  const mine = store.listClients().find((record) => record.clientId === "mine");
  assert.deepEqual({ profile: mine?.profile, allowedRoots: mine?.allowedRoots }, { profile: "local", allowedRoots: [] });
});

test("clients recorded before profiles existed stay sandboxed", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-client-migration-"));
  removeAfterTests(root);
  const file = path.join(root, "jobs.sqlite3");
  // The clients table as it was, with one client in it.
  const before = new DatabaseSync(file);
  before.exec(`
    CREATE TABLE clients (
      client_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      pending_token_hash TEXT,
      capabilities_json TEXT NOT NULL,
      allowed_roots_json TEXT NOT NULL DEFAULT '[]',
      max_active_jobs INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    INSERT INTO clients (client_id, token_hash, capabilities_json, allowed_roots_json, updated_at)
    VALUES ('cc', '${"c".repeat(64)}', '["review","write"]', '["/workspace"]', '2026-01-01T00:00:00.000Z');
  `);
  before.close();

  const store = new JobStore(file);
  t.after(() => store.close());
  assert.deepEqual(store.listClients(), [{
    clientId: "cc",
    tokenHash: "c".repeat(64),
    enabled: true,
    capabilities: ["review", "write"],
    allowedRoots: ["/workspace"],
    maxActiveJobs: 1,
    profile: "sandboxed"
  }]);

  // Only the exact value that widens access does so; anything else written there is sandboxed.
  for (const stored of ["LOCAL", "trusted", "", "local "]) {
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE clients SET profile = ? WHERE client_id = 'cc'").run(stored);
    raw.close();
    assert.equal(store.listClients()[0]?.profile, "sandboxed", JSON.stringify(stored));
  }
});

test("a database from before MCP server lists gains the column and keeps a client's list", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-client-mcp-migration-"));
  removeAfterTests(root);
  const file = path.join(root, "jobs.sqlite3");
  // The clients table at schema version 9, with profiles and without MCP servers.
  const before = new DatabaseSync(file);
  before.exec(`
    CREATE TABLE clients (
      client_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      pending_token_hash TEXT,
      capabilities_json TEXT NOT NULL,
      allowed_roots_json TEXT NOT NULL DEFAULT '[]',
      max_active_jobs INTEGER NOT NULL DEFAULT 1,
      profile TEXT NOT NULL DEFAULT 'sandboxed',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    INSERT INTO clients (client_id, token_hash, capabilities_json, allowed_roots_json, updated_at)
    VALUES ('cc', '${"c".repeat(64)}', '["review","write"]', '["/workspace"]', '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 9;
  `);
  before.close();

  const store = new JobStore(file);
  t.after(() => store.close());
  const [client] = store.listClients();
  assert.equal(client?.mcpServers, undefined);
  store.upsertClient({ ...client!, mcpServers: ["docs", "search"] });
  assert.deepEqual(store.listClients()[0]?.mcpServers, ["docs", "search"]);
  store.upsertClient({ ...client!, mcpServers: [] });
  assert.equal(store.listClients()[0]?.mcpServers, undefined);
});

test("Stop gate leases atomically reuse active and matching completed Jobs", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-stop-gate-"));
  removeAfterTests(root);
  let now = 1_000;
  const store = new JobStore(path.join(root, "jobs.sqlite3"), { now: () => now });
  t.after(() => store.close());
  const base = {
    ownerClientId: "cc",
    sessionKey: "a".repeat(64),
    fingerprint: "b".repeat(64),
    repoRoot: "/repo",
    input: { cwd: "/repo", prompt: "gate", readOnly: true }
  };

  const first = store.claimStopGate(base);
  assert.equal(first.reused, false);
  assert.equal(first.job.status, "queued");
  const duplicate = store.claimStopGate(base);
  assert.equal(duplicate.reused, true);
  assert.equal(duplicate.job.jobId, first.job.jobId);

  const changedWhileActive = store.claimStopGate({ ...base, fingerprint: "c".repeat(64) });
  assert.equal(changedWhileActive.reused, false);
  assert.notEqual(changedWhileActive.job.jobId, first.job.jobId);
  assert.equal(changedWhileActive.supersededJobId, first.job.jobId);
  const duplicateChanged = store.claimStopGate({ ...base, fingerprint: "c".repeat(64) });
  assert.equal(duplicateChanged.reused, true);
  assert.equal(duplicateChanged.job.jobId, changedWhileActive.job.jobId);

  store.transition(first.job.jobId, "cancelled");
  store.transition(changedWhileActive.job.jobId, "running");
  store.transition(changedWhileActive.job.jobId, "completed", { result: { finalMessage: "ALLOW: ok" } });
  assert.equal(
    store.claimStopGate({ ...base, fingerprint: "c".repeat(64) }).job.jobId,
    changedWhileActive.job.jobId
  );

  const changedAfterCompletion = store.claimStopGate(base);
  assert.equal(changedAfterCompletion.reused, false);
  assert.notEqual(changedAfterCompletion.job.jobId, changedWhileActive.job.jobId);
  store.transition(changedAfterCompletion.job.jobId, "running");
  store.transition(changedAfterCompletion.job.jobId, "failed", { errorCode: "TEST", errorMessage: "failed" });
  const retry = store.claimStopGate(base);
  assert.equal(retry.reused, false);
  assert.notEqual(retry.job.jobId, changedAfterCompletion.job.jobId);

  store.transition(retry.job.jobId, "cancelled");
  now += 60 * 60 * 1_000 + 1;
  assert.equal(store.pruneExpiredStopGateLeases(), 1);
});

test("an active Stop gate lease survives closing and reopening SQLite", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-stop-gate-restart-"));
  removeAfterTests(root);
  const dbPath = path.join(root, "jobs.sqlite3");
  const input = {
    ownerClientId: "cc",
    sessionKey: "d".repeat(64),
    fingerprint: "e".repeat(64),
    repoRoot: "/repo",
    input: { cwd: "/repo", prompt: "gate", readOnly: true }
  };
  const original = new JobStore(dbPath);
  const first = original.claimStopGate(input);
  original.close();

  const reopened = new JobStore(dbPath);
  t.after(() => reopened.close());
  const recovered = reopened.claimStopGate(input);
  assert.equal(recovered.reused, true);
  assert.equal(recovered.job.jobId, first.job.jobId);
  assert.equal(recovered.job.status, "queued");
});

test("a store write that fails part way leaves nothing of itself behind", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-store-rollback-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  // A lease too long to be written as a date fails after the claim has already created its
  // job. The claim is one transaction, so that job must not remain.
  assert.throws(
    () => store.claimStopGate({
      ownerClientId: "a", sessionKey: "s".repeat(64), fingerprint: "f".repeat(64),
      repoRoot: "/repo", input: {}, leaseTtlMs: Number.MAX_VALUE
    }),
    RangeError
  );
  assert.deepEqual(store.recentByOwner("a"), []);
  // And the store is usable afterwards.
  assert.equal(store.claimStopGate({
    ownerClientId: "a", sessionKey: "s".repeat(64), fingerprint: "f".repeat(64), repoRoot: "/repo", input: {}
  }).reused, false);
});
