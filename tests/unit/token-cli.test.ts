import assert from "node:assert/strict";
import {
  existsSync,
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
import { hashToken, parseMcpServers, parseProfile } from "../../src/auth/token-authenticator.js";
import { JobStore } from "../../src/jobs/job-store.js";
import {
  ensureClientToken,
  generateClientToken,
  revokeClientToken
} from "../../src/server/token-cli.js";
import { removeAfterTests } from "../support/cleanup.js";

test("client tokens are hashed in SQLite, written 0600, rotatable, and revocable", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-"));
  removeAfterTests(root);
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
  // Windows has no permission bits: a file there takes the access list of its folder.
  if (process.platform !== "win32") assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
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
  removeAfterTests(root);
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
  removeAfterTests(root);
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
  removeAfterTests(root);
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
  removeAfterTests(root);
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
  removeAfterTests(root);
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

test("a local client's token carries its profile, is not tied to roots, and stays out of the shared workspace", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-local-"));
  removeAfterTests(root);
  const stateRoot = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);

  // Inside the workspace a sandboxed client could read it, and with it reach every directory.
  assert.throws(
    () => generateClientToken({
      clientId: "mine", stateRoot, tokenFile: path.join(workspace, "sub", "token"), profile: "local", workspaceRoot: workspace
    }),
    /outside the shared workspace/
  );
  assert.equal(existsSync(stateRoot), false);

  generateClientToken({ clientId: "mine", stateRoot, tokenFile: path.join(root, "token"), profile: "local", workspaceRoot: workspace });
  // A sandboxed client's token may be anywhere; it opens nothing beyond its roots.
  generateClientToken({ clientId: "cc", stateRoot, tokenFile: path.join(workspace, "cc-token"), workspaceRoot: workspace });
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  t.after(() => store.close());
  const records = Object.fromEntries(store.listClients().map((record) => [record.clientId, record]));
  assert.deepEqual(
    { profile: records.mine?.profile, allowedRoots: records.mine?.allowedRoots },
    { profile: "local", allowedRoots: [] }
  );
  assert.deepEqual(
    { profile: records.cc?.profile, allowedRoots: records.cc?.allowedRoots },
    { profile: "sandboxed", allowedRoots: ["/workspace"] }
  );

  // Profiles as an operator names them on a command line.
  assert.equal(parseProfile("local"), "local");
  assert.throws(() => parseProfile("trusted"), /Invalid profile/);

  // A client keeps its profile. During a rotation the old token is still accepted, so a new
  // profile would already apply to it; and a rotation that forgot the profile would quietly
  // change it. Both an install-style reconciliation and a rotation are refused, and neither
  // changes what is stored. Only the profile differs from what is recorded.
  const ccToken = path.join(workspace, "cc-token");
  const before = readFileSync(ccToken, "utf8");
  assert.throws(
    () => ensureClientToken({ clientId: "cc", stateRoot, tokenFile: path.join(root, "cc-local"), allowedRoots: ["/workspace"], profile: "local" }),
    /cannot change/
  );
  assert.throws(() => generateClientToken({ clientId: "mine", stateRoot, tokenFile: path.join(root, "token") }), /cannot change/);
  assert.equal(readFileSync(ccToken, "utf8"), before);
  const after = Object.fromEntries(store.listClients().map((record) => [record.clientId, record.profile]));
  assert.deepEqual(after, { cc: "sandboxed", mine: "local" });

  // Revoked, the client id still owns its jobs, results and artifacts; given out again with
  // another profile it would hand that history to a client of the other profile. Only the same
  // profile may take it up again.
  revokeClientToken({ clientId: "cc", stateRoot });
  assert.throws(
    () => generateClientToken({ clientId: "cc", stateRoot, tokenFile: path.join(root, "cc-local"), profile: "local", workspaceRoot: workspace }),
    /cannot change/
  );
  assert.throws(
    () => ensureClientToken({ clientId: "cc", stateRoot, tokenFile: path.join(root, "cc-local"), allowedRoots: [], profile: "local" }),
    /cannot change/
  );
  assert.equal(store.listClients().find((record) => record.clientId === "cc")?.profile, "sandboxed");
  generateClientToken({ clientId: "cc", stateRoot, tokenFile: ccToken, allowedRoots: ["/workspace"] });
  assert.deepEqual(
    store.listClients().filter((record) => record.clientId === "cc").map((record) => [record.profile, record.enabled]),
    [["sandboxed", true]]
  );
});

test("rotating a revoked client never makes its revoked token valid, not even between two writes", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-revoked-rotate-"));
  removeAfterTests(root);
  const tokenFile = path.join(root, "config", "token");
  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile });
  const revoked = hashToken(readFileSync(tokenFile, "utf8").trim());
  revokeClientToken({ clientId: "cc", stateRoot: root });

  // Every record a rotation stores: a process stopped after any one of them leaves it behind,
  // and the authenticator accepts both the token hash and a pending one.
  const stored: Array<{ enabled: boolean; tokenHash: string; pendingTokenHash?: string }> = [];
  const upsert = JobStore.prototype.upsertClient;
  JobStore.prototype.upsertClient = function (record) {
    stored.push(record);
    return upsert.call(this, record);
  };
  t.after(() => { JobStore.prototype.upsertClient = upsert; });
  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile });
  JobStore.prototype.upsertClient = upsert;

  assert.ok(stored.length > 0);
  assert.deepEqual(
    stored.filter((record) => record.enabled && (record.tokenHash === revoked || record.pendingTokenHash === revoked)),
    []
  );
  // Enabled again, with the new token.
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const authenticator = new TokenAuthenticator(store.listClients());
  assert.equal(authenticator.authenticate(`Bearer ${readFileSync(tokenFile, "utf8").trim()}`)?.clientId, "cc");
});

test("MCP server names are plain config keys, given once each", () => {
  assert.deepEqual(parseMcpServers("docs, search-2,docs,,my_server"), ["docs", "search-2", "my_server"]);
  for (const list of ["a.b", "a b", "$(touch x)", "a=b", "x".repeat(65)]) {
    assert.throws(() => parseMcpServers(list), /Invalid MCP server name/);
  }
});

test("a sandboxed client keeps the MCP servers it was given; install keeps them, a rotation names them again", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-mcp-"));
  removeAfterTests(root);
  const tokenFile = path.join(root, "config", "token");
  const servers = () => {
    const store = new JobStore(path.join(root, "jobs.sqlite3"));
    try {
      return store.listClients().find((record) => record.clientId === "cc")?.mcpServers;
    } finally {
      store.close();
    }
  };
  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile, mcpServers: ["docs", "search"] });
  assert.deepEqual(servers(), ["docs", "search"]);

  // `install` names no MCP servers when it repairs its clients: neither keeping the token nor
  // writing a new one takes them away.
  assert.equal(ensureClientToken({ clientId: "cc", stateRoot: root, tokenFile }).rotated, false);
  assert.deepEqual(servers(), ["docs", "search"]);
  rmSync(tokenFile);
  assert.equal(ensureClientToken({ clientId: "cc", stateRoot: root, tokenFile }).rotated, true);
  assert.deepEqual(servers(), ["docs", "search"]);

  // Like capabilities, a rotation says everything the client has.
  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile, mcpServers: ["docs"] });
  assert.deepEqual(servers(), ["docs"]);
  generateClientToken({ clientId: "cc", stateRoot: root, tokenFile });
  assert.equal(servers(), undefined);
  t.diagnostic("rotation without MCP servers leaves none");
});

test("a local client is given no MCP server list: its Codex already has the host's", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-token-mcp-local-"));
  removeAfterTests(root);
  assert.throws(
    () => generateClientToken({
      clientId: "mine", stateRoot: root, tokenFile: path.join(root, "token"), profile: "local", mcpServers: ["docs"]
    }),
    /local client already uses the host's own MCP servers/
  );
  assert.equal(existsSync(path.join(root, "token")), false);
  t.diagnostic("refused before anything was written");
});
