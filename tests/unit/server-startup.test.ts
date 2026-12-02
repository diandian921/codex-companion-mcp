import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { DaemonLock } from "../../src/server/daemon-lock.js";
import { startDaemon } from "../../src/server/main.js";
import { removeAfterTests } from "../support/cleanup.js";

test("a synchronous daemon initialization failure releases the state lock", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-startup-failure-"));
  removeAfterTests(root);
  const stateRoot = path.join(root, "state");
  mkdirSync(stateRoot);
  // ArtifactStore expects a directory. A regular file forces a failure after the SQLite store
  // and daemon lock have both been opened, exercising reverse-order startup cleanup.
  writeFileSync(path.join(stateRoot, "artifacts"), "not-a-directory");

  assert.throws(() => startDaemon({
    HOME: root,
    USERPROFILE: root,
    PATH: path.join(root, "no-binaries"),
    CODEX_COMPANION_PROJECT_ROOT: root,
    CODEX_COMPANION_STATE_ROOT: stateRoot,
    CODEX_COMPANION_WORKSPACE: root,
    CODEX_COMPANION_PUBLIC_ROOTS: `/workspace,${root}`,
    CODEX_COMPANION_PORT: "0"
  }));

  // The lock is free again: the next start can take it.
  DaemonLock.acquire(stateRoot).release();
});

test("server entry points run when launched through a linked path that contains a space", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion entry "));
  removeAfterTests(root);
  // A directory junction needs no privilege on Windows; elsewhere this is a plain symlink.
  const linked = path.join(root, "linked server");
  symlinkSync(path.join(process.cwd(), "src", "server"), linked, "junction");
  const env = {
    HOME: root,
    USERPROFILE: root,
    PATH: path.join(root, "no-binaries"),
    CODEX_COMPANION_PROJECT_ROOT: root,
    CODEX_COMPANION_STATE_ROOT: path.join(root, "state"),
    CODEX_COMPANION_WORKSPACE: root,
    CODEX_COMPANION_PUBLIC_ROOTS: `/workspace,${root}`,
    CODEX_COMPANION_PORT: "0"
  };
  const launch = (entry: string, until?: RegExp) =>
    new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", path.join(linked, entry)], {
        env,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill(), 30_000);
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (until?.test(stderr)) child.kill();
      });
      // "close" rather than "exit": the output streams may still hold data when the process exits.
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code });
      });
    });

  const daemon = await launch("main.ts", /listening on http:\/\/127\.0\.0\.1:\d+\/mcp/);
  assert.match(daemon.stderr, /listening on http:\/\/127\.0\.0\.1:\d+\/mcp/);

  const report = await launch("doctor.ts");
  assert.equal((JSON.parse(report.stdout) as { buildPresent?: boolean }).buildPresent, false);
  assert.equal(report.code, 1);

  const tokenUsage = await launch("token-cli.ts");
  assert.match(tokenUsage.stderr, /Usage: token-cli <client-id>/);
  assert.equal(tokenUsage.code, 1);
});
