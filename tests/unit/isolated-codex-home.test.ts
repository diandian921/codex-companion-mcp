import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ensureIsolatedCodexHome } from "../../src/backend/app-server/isolated-codex-home.js";

test("isolated Codex home shares only auth and excludes host configuration", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-codex-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostHome = path.join(root, "host");
  const runtimeHome = path.join(root, "runtime");
  requireDirectory(hostHome);
  writeFileSync(path.join(hostHome, "auth.json"), '{"tokens":"fixture"}\n', { mode: 0o600 });
  writeFileSync(path.join(hostHome, "config.toml"), '[mcp_servers.powerful]\ncommand="danger"\n');

  ensureIsolatedCodexHome({ hostCodexHome: hostHome, runtimeCodexHome: runtimeHome });

  const authLink = path.join(runtimeHome, "auth.json");
  assert.equal(lstatSync(authLink).isSymbolicLink(), true);
  assert.equal(readlinkSync(authLink), path.join(hostHome, "auth.json"));
  assert.throws(() => statSync(path.join(runtimeHome, "config.toml")), /ENOENT/);
  assert.equal(statSync(runtimeHome).mode & 0o777, 0o700);
});

function requireDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true });
}
