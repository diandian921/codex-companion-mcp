import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { HostPathPolicy, WorkspacePolicy } from "../../src/policy/workspace-policy.js";
import { removeAfterTests } from "../support/cleanup.js";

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
  removeAfterTests(temp);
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
  // (A junction needs no privilege on Windows; elsewhere this is a plain symlink.)
  symlinkSync(outside, path.join(hostRoot, "escape"), "junction");
  removeAfterTests(temp);

  const policy = new WorkspacePolicy({ hostRoot, clientRoots: ["/workspace"] });
  assert.throws(() => policy.resolve("/workspace/escape/secret.txt"), { code: "SYMLINK_ESCAPE" });
});

test("rejects a path through a link whose target does not exist yet", (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "codex-companion-path-"));
  const hostRoot = path.join(temp, "workspace");
  mkdirSync(hostRoot);
  removeAfterTests(temp);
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
  removeAfterTests(temp);

  const policy = new WorkspacePolicy({ hostRoot, clientRoots: ["/workspace"] });
  assert.equal(
    policy.resolve("/workspace/project/new/nested/file.txt"),
    path.join(realpathSync.native(hostRoot), "project/new/nested/file.txt")
  );
});

test("a host path is the place it names, made canonical", (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "codex-companion-host-path-"));
  removeAfterTests(temp);
  mkdirSync(path.join(temp, "real", "project"), { recursive: true });
  // (A junction needs no privilege on Windows; elsewhere this is a plain symlink.)
  symlinkSync(path.join(temp, "real"), path.join(temp, "alias"), "junction");
  const canonical = path.join(realpathSync.native(temp), "real", "project");
  const policy = new HostPathPolicy();

  // No root maps or bounds it; a link in the path is followed to where it leads.
  assert.deepEqual(policy.locate(path.join(temp, "alias", "project")), { hostPath: canonical, clientPath: canonical });
  assert.equal(policy.resolve(path.join(temp, "real", "project", "not", "created.txt")), path.join(canonical, "not", "created.txt"));
  assert.throws(() => policy.resolve("project"), { code: "PATH_OUTSIDE_ROOT" });
  // A write through a link whose target is missing would create that target, wherever it is.
  symlinkSync(path.join(temp, "missing"), path.join(temp, "real", "dangling"), "junction");
  assert.throws(() => policy.resolve(path.join(temp, "real", "dangling")), { code: "SYMLINK_ESCAPE" });
});
