import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspacePolicy } from "../../src/policy/workspace-policy.js";

test("maps a container workspace path to its canonical host path", () => {
  const hostRoot = process.cwd();
  const policy = new WorkspacePolicy({
    hostRoot,
    clientRoots: ["/workspace", hostRoot]
  });

  assert.equal(
    policy.resolve("/workspace/teamworkspace/project"),
    path.join(hostRoot, "teamworkspace/project")
  );
});

test("accepts its own canonical host path for persisted-job resume", (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "codex-companion-resume-path-"));
  const root = path.join(temp, "workspace");
  mkdirSync(root);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const policy = new WorkspacePolicy({ hostRoot: root, clientRoots: ["/workspace"] });
  assert.equal(policy.resolve(root), realpathSync.native(root));
});

test("rejects traversal and sibling-prefix paths", () => {
  const hostRoot = process.cwd();
  const policy = new WorkspacePolicy({
    hostRoot,
    clientRoots: ["/workspace", hostRoot]
  });

  assert.throws(() => policy.resolve("/workspace/../.ssh"), { code: "PATH_OUTSIDE_ROOT" });
  assert.throws(() => policy.resolve("/workspace-evil/project"), { code: "PATH_OUTSIDE_ROOT" });
});

test("rejects a symlink that escapes the canonical host root", (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "codex-companion-path-"));
  const hostRoot = path.join(temp, "workspace");
  const outside = path.join(temp, "outside");
  mkdirSync(hostRoot);
  mkdirSync(outside);
  symlinkSync(outside, path.join(hostRoot, "escape"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const policy = new WorkspacePolicy({ hostRoot, clientRoots: ["/workspace"] });
  assert.throws(() => policy.resolve("/workspace/escape/secret.txt"), { code: "SYMLINK_ESCAPE" });
});

test("rejects a path through a link whose target does not exist yet", (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "codex-companion-path-"));
  const hostRoot = path.join(temp, "workspace");
  mkdirSync(hostRoot);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  // A write to such a path would follow the link and create its target outside the root.
  // (A junction needs no privilege on Windows; elsewhere this is a plain symlink.)
  symlinkSync(path.join(temp, "outside-not-created"), path.join(hostRoot, "report.md"), "junction");

  const policy = new WorkspacePolicy({ hostRoot, clientRoots: ["/workspace"] });
  assert.throws(() => policy.resolve("/workspace/report.md"), { code: "SYMLINK_ESCAPE" });
  assert.throws(() => policy.resolve("/workspace/report.md/nested.txt"), { code: "SYMLINK_ESCAPE" });
});

test("allows a not-yet-created path below a canonical in-root parent", (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "codex-companion-path-"));
  const hostRoot = path.join(temp, "workspace");
  mkdirSync(path.join(hostRoot, "project"), { recursive: true });
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const policy = new WorkspacePolicy({ hostRoot, clientRoots: ["/workspace"] });
  assert.equal(
    policy.resolve("/workspace/project/new/nested/file.txt"),
    path.join(realpathSync.native(hostRoot), "project/new/nested/file.txt")
  );
});
