import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { chmodSync, mkdtempSync } from "node:fs";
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
