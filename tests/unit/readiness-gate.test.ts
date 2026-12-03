import assert from "node:assert/strict";
import test from "node:test";

import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { ReadinessGate } from "../../src/backend/readiness-gate.js";
import { parseDaemonConfig } from "../../src/server/config.js";

test("readiness gate rejects unauthenticated and unsupported Codex runtimes", async () => {
  const unsupported = new ReadinessGate(backend("0.999.0", true), "0.144.1");
  await assert.rejects(() => unsupported.requireReady(), /unsupported/i);
  const loggedOut = new ReadinessGate(backend("0.144.1", false), "0.144.1");
  await assert.rejects(() => loggedOut.requireReady(), /authenticated/i);
  const ready = new ReadinessGate(backend("0.144.1", true), "0.144.1");
  assert.equal((await ready.requireReady()).ready, true);
});

test("readiness gate refreshes stale login state without a daemon restart", async () => {
  let now = 0;
  let authenticated = false;
  let probes = 0;
  const dynamic = backend("0.144.1", false);
  dynamic.probe = async () => {
    probes += 1;
    return { available: true, authenticated, codexVersion: "0.144.1", backend: "app-server" };
  };
  const gate = new ReadinessGate(dynamic, "0.144.1", {
    readyTtlMs: 60_000,
    failureTtlMs: 5_000,
    now: () => now
  });

  await assert.rejects(() => gate.requireReady(), /authenticated/i);
  authenticated = true;
  now = 4_999;
  await assert.rejects(() => gate.requireReady(), /authenticated/i);
  assert.equal(probes, 1);
  now = 5_001;
  assert.equal((await gate.requireReady()).ready, true);
  assert.equal(probes, 2);

  authenticated = false;
  now += 60_001;
  await assert.rejects(() => gate.requireReady(), /authenticated/i);
  assert.equal(probes, 3);
});

test("forced readiness probes refresh immediately and concurrent callers share one probe", async () => {
  let authenticated = false;
  let probes = 0;
  let release!: () => void;
  const dynamic = backend("0.144.1", false);
  dynamic.probe = async () => {
    probes += 1;
    await new Promise<void>((resolve) => (release = resolve));
    return { available: true, authenticated, codexVersion: "0.144.1", backend: "app-server" };
  };
  const gate = new ReadinessGate(dynamic, "0.144.1");
  const first = gate.probe({ force: true });
  const second = gate.probe({ force: true });
  assert.equal(probes, 1);
  authenticated = true;
  release();
  assert.equal((await first).ready, true);
  assert.equal((await second).ready, true);
  assert.equal(probes, 1);

  authenticated = false;
  const refreshed = gate.probe({ force: true });
  assert.equal(probes, 2);
  release();
  assert.equal((await refreshed).ready, false);
});

test("a validated version list accepts any member and strict mode rejects the rest", async () => {
  const list = ["0.144.1", "0.144.5"];
  assert.equal((await new ReadinessGate(backend("0.144.5", true), list).requireReady()).ready, true);
  assert.equal((await new ReadinessGate(backend("0.144.1", true), "0.144.1,0.144.5").requireReady()).ready, true);
  await assert.rejects(() => new ReadinessGate(backend("0.145.0", true), list).requireReady(), /unsupported/i);
  const strict = new ReadinessGate(backend("0.145.0", true), list, { mode: "strict" });
  await assert.rejects(() => strict.requireReady("review"), { code: "CODEX_INCOMPATIBLE" });
});

test("default daemon mode serves all operations on an unvalidated version and still requires login", async () => {
  const { supportedCodexVersion, versionMode } = parseDaemonConfig({});
  const gate = new ReadinessGate(backend("0.172.0", true), supportedCodexVersion, { mode: versionMode });
  const state = await gate.requireReady();
  assert.equal(state.ready, true);
  assert.equal(state.compatible, false);
  assert.match(state.compatibilityWarning ?? "", /not in the validated set/i);
  assert.equal((await gate.requireReady("review")).ready, true);
  await assert.rejects(
    () => new ReadinessGate(backend("0.172.0", false), supportedCodexVersion, { mode: versionMode }).requireReady(),
    { code: "CODEX_UNAUTHENTICATED" }
  );
});

function backend(version: string, authenticated: boolean): CodexBackend {
  return {
    async probe() { return { available: true, authenticated, codexVersion: version, backend: "app-server" }; },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
}

test("review-warn admits only native review on an unvalidated version", async () => {
  const { supportedCodexVersion, versionMode } = parseDaemonConfig({
    CODEX_COMPANION_CODEX_VERSION_MODE: "review-warn"
  });
  const gate = new ReadinessGate(backend("0.172.0", true), supportedCodexVersion, { mode: versionMode });
  assert.match((await gate.requireReady("review")).compatibilityWarning ?? "", /Only native read-only review/);
  await assert.rejects(() => gate.requireReady(), { code: "CODEX_INCOMPATIBLE" });
  const supported = new ReadinessGate(backend("0.144.1", true), supportedCodexVersion, { mode: versionMode });
  assert.equal((await supported.requireReady()).compatible, true);
});
