import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { TokenAuthenticator } from "../../src/auth/token-authenticator.js";
import { hashToken } from "../../src/auth/token-authenticator.js";
import { JobStore } from "../../src/jobs/job-store.js";
import {
  ensureClientToken,
  generateClientToken,
  revokeClientToken
} from "../../src/server/token-cli.js";

test("client tokens are hashed in SQLite, written 0600, rotatable, and revocable", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, "config", "token");
  generateClientToken({
    clientId: "cc",
    stateRoot: root,
    tokenFile,
    capabilities: ["review"],
    allowedRoots: ["/workspace/team"],
    maxActiveJobs: 2
  });
  const first = readFileSync(tokenFile, "utf8").trim();
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  assert.equal(store.listClients()[0]?.tokenHash.includes(first), false);
  assert.deepEqual(store.listClients()[0]?.allowedRoots, ["/workspace/team"]);
  assert.equal(store.listClients()[0]?.maxActiveJobs, 2);
  assert.deepEqual(store.listClients()[0]?.capabilities, ["review"]);
  assert.equal(new TokenAuthenticator(store.listClients()).authenticate(`Bearer ${first}`)?.clientId, "cc");
  store.close();

  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile });
  const second = readFileSync(tokenFile, "utf8").trim();
  const rotatedStore = new JobStore(path.join(root, "jobs.sqlite3"));
  assert.equal(new TokenAuthenticator(rotatedStore.listClients()).authenticate(`Bearer ${first}`), undefined);
  assert.equal(new TokenAuthenticator(rotatedStore.listClients()).authenticate(`Bearer ${second}`)?.clientId, "cc");
  rotatedStore.close();

  assert.equal(revokeClientToken({ clientId: "cc", stateRoot: root }), true);
  const revokedStore = new JobStore(path.join(root, "jobs.sqlite3"));
  assert.equal(new TokenAuthenticator(revokedStore.listClients()).authenticate(`Bearer ${second}`), undefined);
  revokedStore.close();
});

test("a live provider revokes tokens on the next request without a fresh authenticator", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, "config", "token");
  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile, capabilities: ["review"] });
  const token = readFileSync(tokenFile, "utf8").trim();
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  // One long-lived authenticator backed by a live store provider — the daemon never rebuilds it.
  const authenticator = new TokenAuthenticator(() => store.listClients());
  assert.equal(authenticator.authenticate(`Bearer ${token}`)?.clientId, "cc");
  assert.equal(revokeClientToken({ clientId: "cc", stateRoot: root }), true);
  assert.equal(authenticator.authenticate(`Bearer ${token}`), undefined);
});

test("a failed token-file swap preserves the previously valid client token", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-failed-swap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, "config", "token");
  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile });
  const previous = readFileSync(tokenFile, "utf8").trim();

  rmSync(tokenFile);
  mkdirSync(tokenFile);
  assert.throws(
    () => generateClientToken({ clientId: "cc", stateRoot: root, tokenFile }),
    /directory|rename|EISDIR|ENOTDIR/i
  );

  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const authenticator = new TokenAuthenticator(store.listClients());
  assert.equal(authenticator.authenticate(`Bearer ${previous}`)?.clientId, "cc");
  assert.equal(readdirSync(path.dirname(tokenFile)).some((name) => name.endsWith(".tmp")), false);
});

test("install token reconciliation repairs a missing database record and is then idempotent", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-reconcile-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, "config", "token");
  mkdirSync(path.dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, "orphaned-token\n", { mode: 0o600 });

  const repaired = ensureClientToken({
    clientId: "cc",
    stateRoot: root,
    tokenFile,
    capabilities: ["review"],
    allowedRoots: ["/workspace"],
    maxActiveJobs: 2
  });
  assert.equal(repaired.rotated, true);
  const repairedToken = readFileSync(tokenFile, "utf8").trim();
  assert.notEqual(repairedToken, "orphaned-token");

  const unchanged = ensureClientToken({
    clientId: "cc",
    stateRoot: root,
    tokenFile,
    capabilities: ["review"],
    allowedRoots: ["/workspace"],
    maxActiveJobs: 2
  });
  assert.equal(unchanged.rotated, false);
  assert.equal(readFileSync(tokenFile, "utf8").trim(), repairedToken);

  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  assert.equal(new TokenAuthenticator(store.listClients()).authenticate(`Bearer ${repairedToken}`)?.clientId, "cc");
});

test("install token reconciliation promotes a crash-pending file without rotating it again", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-reconcile-pending-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, "config", "token");
  mkdirSync(path.dirname(tokenFile), { recursive: true });
  const currentToken = "token-already-renamed-before-crash";
  writeFileSync(tokenFile, `${currentToken}\n`, { mode: 0o600 });
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  store.upsertClient({
    clientId: "cc",
    tokenHash: hashToken("old-token"),
    pendingTokenHash: hashToken(currentToken),
    enabled: true,
    capabilities: ["review"],
    allowedRoots: ["/workspace"],
    maxActiveJobs: 1
  });
  store.close();

  const result = ensureClientToken({
    clientId: "cc",
    stateRoot: root,
    tokenFile,
    capabilities: ["review"],
    allowedRoots: ["/workspace"],
    maxActiveJobs: 1
  });
  assert.equal(result.rotated, false);
  assert.equal(readFileSync(tokenFile, "utf8").trim(), currentToken);

  const reconciled = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => reconciled.close());
  const record = reconciled.listClients()[0];
  assert.equal(record?.tokenHash, hashToken(currentToken));
  assert.equal(record?.pendingTokenHash, undefined);
});

test("client token policy rejects relative roots before writing state", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-relative-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(
    () => generateClientToken({
      clientId: "cc",
      stateRoot: root,
      tokenFile: path.join(root, "token"),
      allowedRoots: ["workspace"]
    }),
    /absolute paths/
  );
  assert.equal(readdirSync(root).length, 0);
});
