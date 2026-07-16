import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { DaemonLock } from "../../src/server/daemon-lock.js";

test("only one daemon can own a state root and the lock is reusable after close", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-daemon-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = DaemonLock.acquire(root);
  assert.throws(() => DaemonLock.acquire(root), /already running/i);
  first.release();
  const replacement = DaemonLock.acquire(root);
  replacement.release();
});
