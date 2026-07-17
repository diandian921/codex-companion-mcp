import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startDaemon } from "../../src/server/main.js";

test("a synchronous daemon initialization failure releases the state lock", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-startup-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = path.join(root, "state");
  mkdirSync(stateRoot);
  // ArtifactStore expects a directory. A regular file forces a failure after the SQLite store
  // and daemon lock have both been opened, exercising reverse-order startup cleanup.
  writeFileSync(path.join(stateRoot, "artifacts"), "not-a-directory");

  assert.throws(() => startDaemon({
    HOME: root,
    PATH: path.join(root, "no-binaries"),
    CODEX_COMPANION_PROJECT_ROOT: root,
    CODEX_COMPANION_STATE_ROOT: stateRoot,
    CODEX_COMPANION_WORKSPACE: root,
    CODEX_COMPANION_PUBLIC_ROOTS: `/workspace,${root}`,
    CODEX_COMPANION_PORT: "0"
  }));

  assert.equal(existsSync(path.join(stateRoot, "daemon.lock")), false);
});
