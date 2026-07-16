import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { AppServerBackend } from "../../src/backend/app-server/app-server-backend.js";
import { CompanionError } from "../../src/errors.js";

test("aborting a vendored turn sends App Server turn/interrupt", async (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), "companion-appserver-cancel-"));
  const bin = mkdtempSync(path.join(tmpdir(), "companion-fake-codex-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const fixture = await import(pathToFileURL(path.join(
    process.cwd(), "vendor/openai-codex-plugin-cc/tests/fake-codex-fixture.mjs"
  )).href) as { installFakeCodex(dir: string, behavior: string): void; buildEnv(dir: string): NodeJS.ProcessEnv };
  fixture.installFakeCodex(bin, "interruptible-slow-task");
  const vendor = await import(pathToFileURL(path.join(
    process.cwd(), "vendor/openai-codex-plugin-cc/plugins/codex/scripts/lib/codex.mjs"
  )).href) as { runAppServerTurn(cwd: string, options: Record<string, unknown>): Promise<{ status: number; turnId: string }> };
  const controller = new AbortController();
  let abortedAt = 0;
  const result = await vendor.runAppServerTurn(repo, {
    prompt: "wait until cancelled",
    sandbox: "read-only",
    persistThread: true,
    env: fixture.buildEnv(bin),
    signal: controller.signal,
    onProgress(event: { turnId?: string }) {
      if (event.turnId) {
        abortedAt = Date.now();
        controller.abort();
      }
    }
  });
  const state = JSON.parse(readFileSync(path.join(bin, "fake-codex-state.json"), "utf8")) as {
    lastInterrupt: { turnId: string } | null;
  };
  assert.equal(result.status, 1);
  assert.ok(abortedAt > 0);
  assert.ok(Date.now() - abortedAt < 1_500, "turn/interrupt should finish promptly after abort");
  assert.equal(state.lastInterrupt?.turnId, result.turnId);
});

test("a non-zero App Server turn becomes a coded backend failure", async (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), "companion-appserver-failure-"));
  const bin = mkdtempSync(path.join(tmpdir(), "companion-fake-codex-failure-"));
  const hostCodexHome = path.join(repo, "host-codex");
  const runtimeCodexHome = path.join(repo, "runtime-codex");
  const runtimeHome = path.join(repo, "runtime-home");
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });
  mkdirSync(hostCodexHome);
  writeFileSync(path.join(hostCodexHome, "auth.json"), "{}\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const fixture = await import(pathToFileURL(path.join(
    process.cwd(), "vendor/openai-codex-plugin-cc/tests/fake-codex-fixture.mjs"
  )).href) as { installFakeCodex(dir: string, behavior: string): void; buildEnv(dir: string): NodeJS.ProcessEnv };
  fixture.installFakeCodex(bin, "failed-task");
  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: repo,
    env: fixture.buildEnv(bin),
    hostCodexHome,
    runtimeCodexHome,
    runtimeHome
  });
  await assert.rejects(
    () => backend.task({ cwd: repo, prompt: "fail", readOnly: true }),
    (error: unknown) => error instanceof CompanionError && error.code === "CODEX_UNAVAILABLE"
  );
});
