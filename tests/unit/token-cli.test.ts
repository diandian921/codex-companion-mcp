import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { TokenAuthenticator } from "../../src/auth/token-authenticator.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { generateClientToken, revokeClientToken } from "../../src/server/token-cli.js";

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
