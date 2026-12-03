import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AppServerBackend } from "../../src/backend/app-server/app-server-backend.js";
import { removeAfterTests } from "../support/cleanup.js";

test("the readiness probe finds Codex installed the way npm installs it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-probe-version-"));
  removeAfterTests(root);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  // npm puts a script on POSIX and a `codex.cmd` launcher for it on Windows; Windows finds the
  // launcher only through a shell. This Codex only answers the version question.
  writeFileSync(path.join(bin, "codex"), '#!/usr/bin/env node\nconsole.log("codex-cli 0.144.1");\n', { mode: 0o755 });
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "%~dp0codex" %*\r\n`);
  }
  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: root,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
    hostCodexHome: path.join(root, "host-codex"),
    runtimeCodexHome: path.join(root, "runtime-codex"),
    runtimeHome: path.join(root, "runtime-home")
  });

  // Whatever the sign-in turns out to be, the version is what the installed Codex reports.
  const probe = await backend.probe();
  assert.equal(probe.codexVersion, "0.144.1", probe.detail);
});
