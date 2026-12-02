import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { DaemonLock } from "../../src/server/daemon-lock.js";
import { removeAfterTests } from "../support/cleanup.js";

test("only one daemon can own a state root and the lock is reusable after close", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-daemon-lock-"));
  removeAfterTests(root);
  const first = DaemonLock.acquire(root);
  assert.throws(() => DaemonLock.acquire(root), /already running/i);
  first.release();
  const replacement = DaemonLock.acquire(root);
  replacement.release();
});

test("a lock file that cannot be written is refused instead of passing for a lock", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-daemon-lock-readonly-"));
  removeAfterTests(root);
  DaemonLock.acquire(root).release();
  const file = path.join(root, "daemon.lock.sqlite3");
  // As after a start under another account, or a restore from a backup.
  chmodSync(file, 0o444);
  t.after(() => chmodSync(file, 0o644));

  // Opened read-only, the file would lock nothing: two daemons could both "hold" it.
  assert.throws(() => DaemonLock.acquire(root), { code: "LOCK_FILE_READONLY" });
});

test("a daemon in another process holds the lock until it dies, however it dies", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-daemon-lock-crash-"));
  removeAfterTests(root);
  const holder = fork(path.join(process.cwd(), "tests/fixtures/lock-holder.ts"), [root], {
    stdio: ["ignore", "ignore", "inherit", "ipc"]
  });
  const exited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
  t.after(async () => {
    holder.kill("SIGKILL");
    await exited;
  });
  await new Promise<void>((resolve, reject) => {
    holder.once("message", () => resolve());
    holder.once("exit", (code) => reject(new Error(`the lock holder exited (${code}) before taking the lock`)));
  });

  assert.throws(() => DaemonLock.acquire(root), /already running/i);

  // Killed outright, the holder gets no chance to release anything. The state root must not
  // stay locked: the next daemon start has to succeed without anyone cleaning up by hand.
  holder.kill("SIGKILL");
  await exited;
  DaemonLock.acquire(root).release();
});

// Versions before the SQLite lock wrote `daemon.lock`: the daemon's pid and the start time `ps`
// reported for it. Such a daemon does not see the new lock.
function earlierVersionRecord(root: string, pid: number, processStarted: string): void {
  writeFileSync(path.join(root, "daemon.lock"), `${JSON.stringify({ pid, processStarted, nonce: "earlier" })}\n`);
}

function startTime(pid: number): string {
  return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
}

test("a daemon of an earlier version still running on the state root stops a new one from starting", { skip: process.platform === "win32" && "earlier versions ran only where ps reports start times" }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-daemon-lock-earlier-"));
  removeAfterTests(root);
  const earlier = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => earlier.once("exit", () => resolve()));
  t.after(async () => {
    if (earlier.exitCode === null) earlier.kill("SIGKILL");
    await exited;
  });
  earlierVersionRecord(root, earlier.pid!, startTime(earlier.pid!));

  assert.throws(() => DaemonLock.acquire(root), /earlier version of Codex Companion is still running .*pid \d+/);

  // Once it has stopped, its record is only a leftover; the refusal held no lock of its own.
  earlier.kill("SIGKILL");
  await exited;
  DaemonLock.acquire(root).release();
});

test("an earlier version's record that no longer describes a running daemon is ignored", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-daemon-lock-leftover-"));
  removeAfterTests(root);
  const leftovers: Array<[string, () => void]> = [
    // The pid now belongs to another process: this one, started at another time.
    ["a reused pid", () => earlierVersionRecord(root, process.pid, "Thu Jan  1 00:00:00 1970")],
    // Recorded where `ps` gave nothing.
    ["no start time", () => earlierVersionRecord(root, process.pid, "")],
    ["an unreadable record", () => writeFileSync(path.join(root, "daemon.lock"), "{not json")]
  ];
  for (const [why, write] of leftovers) {
    write();
    assert.doesNotThrow(() => DaemonLock.acquire(root).release(), why);
  }
});
