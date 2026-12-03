import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test from "node:test";

import { startDaemon } from "../../src/server/main.js";
import { removeAfterTests } from "../support/cleanup.js";

const SLOW_MS = 3_000;

/** The command lines of the processes still running that mention `text`. */
function processesMentioning(text: string): string[] {
  const listed = process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"], { encoding: "utf8", windowsHide: true }).stdout
    : spawnSync("ps", ["-eo", "args"], { encoding: "utf8" }).stdout;
  return listed.split(/\r?\n/).filter((line) => line.includes(text) && !line.includes("Get-CimInstance"));
}

test("closing the daemon while it checks on Codex leaves nothing of the check running", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-probe-close-")));
  removeAfterTests(root);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  mkdirSync(path.join(root, "workspace"));
  // A Codex that is still answering the version question when the daemon closes.
  writeFileSync(path.join(bin, "codex"), [
    "#!/usr/bin/env node",
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_MS * 3});`,
    'console.log("codex-cli 0.144.1");'
  ].join("\n"), { mode: 0o755 });
  if (process.platform === "win32") writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "%~dp0codex" %*\r\n`);
  const daemon = startDaemon({
    ...process.env, HOME: root, USERPROFILE: root,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    CODEX_COMPANION_PROJECT_ROOT: process.cwd(), CODEX_COMPANION_STATE_ROOT: path.join(root, "state"),
    CODEX_COMPANION_WORKSPACE: path.join(root, "workspace"), CODEX_COMPANION_PUBLIC_ROOTS: "/workspace",
    CODEX_COMPANION_PORT: "0"
  });
  t.after(() => daemon.close());
  if (!daemon.listener.listening) await new Promise<void>((resolve) => daemon.listener.once("listening", resolve));
  // The check the daemon begins as it starts has reached Codex.
  const deadline = Date.now() + 15_000;
  while (processesMentioning(bin).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(processesMentioning(bin).length > 0, "the check started Codex");

  await daemon.close();
  assert.deepEqual(processesMentioning(bin), []);
});

test("the daemon keeps answering while it finds out whether Codex is ready", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-responsive-")));
  removeAfterTests(root);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  mkdirSync(path.join(root, "workspace"));
  // A Codex that takes its time to say which version it is, as Codex started through a launcher
  // can on a busy machine.
  writeFileSync(path.join(bin, "codex"), [
    "#!/usr/bin/env node",
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_MS});`,
    'console.log("codex-cli 0.144.1");'
  ].join("\n"), { mode: 0o755 });
  if (process.platform === "win32") writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "%~dp0codex" %*\r\n`);

  const daemon = startDaemon({
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    CODEX_COMPANION_PROJECT_ROOT: process.cwd(),
    CODEX_COMPANION_STATE_ROOT: path.join(root, "state"),
    CODEX_COMPANION_WORKSPACE: path.join(root, "workspace"),
    CODEX_COMPANION_PUBLIC_ROOTS: "/workspace",
    CODEX_COMPANION_PORT: "0"
  });
  t.after(() => daemon.close());
  if (!daemon.listener.listening) await new Promise<void>((resolve) => daemon.listener.once("listening", resolve));
  const health = `http://127.0.0.1:${(daemon.listener.address() as AddressInfo).port}/healthz`;

  // The daemon looks at Codex as it starts, and again whenever a request finds the answer stale.
  // Through all of that it never stops to wait for Codex. The daemon runs in this process, so a
  // stop would show as a stall of this event loop, whatever the requests themselves cost.
  const stalls = monitorEventLoopDelay({ resolution: 10 });
  stalls.enable();
  const until = Date.now() + SLOW_MS * 3;
  let answered = 0;
  while (Date.now() < until) {
    if ((await fetch(health)).status) answered += 1;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  stalls.disable();
  assert.ok(answered > 0);
  const longest = stalls.max / 1e6;
  assert.ok(longest < SLOW_MS / 3, `the daemon stalled for ${Math.round(longest)} ms`);
});
