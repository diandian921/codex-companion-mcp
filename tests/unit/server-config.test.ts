import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { parseDaemonConfig } from "../../src/server/config.js";

test("daemon configuration fails fast on non-finite and out-of-range numeric values", () => {
  for (const [key, value] of [
    ["CODEX_COMPANION_PORT", "NaN"],
    ["CODEX_COMPANION_PORT", "65536"],
    ["CODEX_COMPANION_RESULT_TTL_DAYS", "Infinity"],
    ["CODEX_COMPANION_RESULT_TTL_DAYS", "0"],
    ["CODEX_COMPANION_CANCEL_GRACE_MS", "-1"],
    ["CODEX_COMPANION_STATUS_MAX_WAIT_MS", "abc"]
  ] as const) {
    assert.throws(() => parseDaemonConfig({ [key]: value }), new RegExp(key));
  }

  const config = parseDaemonConfig({
    CODEX_COMPANION_PORT: "0",
    CODEX_COMPANION_RESULT_TTL_DAYS: "0.5",
    CODEX_COMPANION_CANCEL_GRACE_MS: "250",
    CODEX_COMPANION_STATUS_MAX_WAIT_MS: "90000",
    CODEX_COMPANION_RETENTION_INTERVAL_MS: "60000",
    CODEX_HOME: "/injected/codex-home"
  });
  assert.equal(config.port, 0);
  assert.equal(config.resultTtlMs, 12 * 60 * 60 * 1_000);
  assert.equal(config.cancelGraceMs, 250);
  assert.equal(config.statusMaxWaitMs, 90_000);
  assert.equal(config.retentionIntervalMs, 60_000);
  assert.equal(config.hostCodexHome, path.resolve("/injected/codex-home"));
});

test("daemon configuration rejects ambiguous compatibility and workspace policy values", () => {
  assert.throws(
    () => parseDaemonConfig({ CODEX_COMPANION_CODEX_VERSION_MODE: "warning" }),
    /CODEX_COMPANION_CODEX_VERSION_MODE/
  );
  assert.throws(
    () => parseDaemonConfig({ CODEX_COMPANION_SUPPORTED_CODEX_VERSION: " , " }),
    /CODEX_COMPANION_SUPPORTED_CODEX_VERSION/
  );
  assert.throws(
    () => parseDaemonConfig({ CODEX_COMPANION_PUBLIC_ROOTS: "workspace" }),
    /CODEX_COMPANION_PUBLIC_ROOTS/
  );
});

test("shared skill roots are absolute directories, none unless configured", () => {
  assert.deepEqual(parseDaemonConfig({}).sharedSkillRoots, []);
  assert.deepEqual(
    parseDaemonConfig({ CODEX_COMPANION_SHARED_SKILLS: "/a/skills, /b/skills,,/a/skills" }).sharedSkillRoots,
    [path.resolve("/a/skills"), path.resolve("/b/skills")]
  );
  assert.throws(() => parseDaemonConfig({ CODEX_COMPANION_SHARED_SKILLS: "skills" }), /CODEX_COMPANION_SHARED_SKILLS/);
});
