import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { workspaceFingerprint } from "../../src/jobs/workspace-fingerprint.js";
import { removeAfterTests } from "../support/cleanup.js";

test("workspace fingerprint changes when dirty contents change without changing porcelain status", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-fingerprint-"));
  removeAfterTests(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Test"]);
  writeFileSync(path.join(root, "tracked.txt"), "base\n");
  git(root, ["add", "tracked.txt"]);
  git(root, ["commit", "-qm", "test: base"]);

  writeFileSync(path.join(root, "tracked.txt"), "first dirty value\n");
  const trackedFirst = workspaceFingerprint(root);
  writeFileSync(path.join(root, "tracked.txt"), "second dirty value\n");
  assert.notEqual(workspaceFingerprint(root), trackedFirst);

  writeFileSync(path.join(root, "untracked.txt"), "first untracked value\n");
  const untrackedFirst = workspaceFingerprint(root);
  writeFileSync(path.join(root, "untracked.txt"), "second untracked value\n");
  assert.notEqual(workspaceFingerprint(root), untrackedFirst);
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}
