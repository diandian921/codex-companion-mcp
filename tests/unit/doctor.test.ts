import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { hashToken } from "../../src/auth/token-authenticator.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { doctor } from "../../src/server/doctor.js";
import { removeAfterTests } from "../support/cleanup.js";

test("doctor honors warn compatibility mode exactly like the daemon", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-doctor-"));
  removeAfterTests(root);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  store.upsertClient({ clientId: "cc", tokenHash: hashToken("x".repeat(40)), enabled: true });
  store.close();
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "9.9.9", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };

  const result = await doctor({
    CODEX_COMPANION_PROJECT_ROOT: root,
    CODEX_COMPANION_STATE_ROOT: root,
    CODEX_COMPANION_WORKSPACE: root,
    CODEX_COMPANION_SUPPORTED_CODEX_VERSION: "1.2.3",
    CODEX_COMPANION_CODEX_VERSION_MODE: "warn"
  }, { backend, buildPresent: true });

  assert.equal(result.ready, true);
  assert.equal(result.backend.ready, true);
  assert.equal(result.backend.compatible, false);
  assert.equal(result.backend.mode, "warn");
  assert.match(result.backend.compatibilityWarning ?? "", /serving anyway/);
});
