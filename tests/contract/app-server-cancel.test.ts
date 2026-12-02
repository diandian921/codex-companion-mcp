import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { AppServerBackend } from "../../src/backend/app-server/app-server-backend.js";
import { CompanionError } from "../../src/errors.js";
import { canSymlink, SYMLINKS_UNAVAILABLE } from "../support/cleanup.js";

// The vendored getCodexAvailability() probes `codex --version` / `codex app-server --help`
// on the ambient PATH (it does not receive options.env), so make the fake codex reachable
// there for the duration of the test. This keeps the suite hermetic: it no longer depends on
// a real Codex install being present on the machine running the tests.
function usePath(t: TestContext, binDir: string): void {
  const previous = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previous ?? ""}`;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
}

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
  usePath(t, bin);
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

test("an aborted transfer never starts or waits for a vendored session import", async (t) => {
  // The backend links the host's auth file into its own Codex home.
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  const repo = mkdtempSync(path.join(tmpdir(), "companion-appserver-transfer-cancel-"));
  const bin = mkdtempSync(path.join(tmpdir(), "companion-fake-codex-transfer-cancel-"));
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
  const transcript = path.join(repo, "session.jsonl");
  writeFileSync(transcript, '{"type":"user","sessionId":"cancelled-transfer","message":{"content":"hello"}}\n');
  const fixture = await import(pathToFileURL(path.join(
    process.cwd(), "vendor/openai-codex-plugin-cc/tests/fake-codex-fixture.mjs"
  )).href) as { installFakeCodex(dir: string, behavior: string): void; buildEnv(dir: string): NodeJS.ProcessEnv };
  fixture.installFakeCodex(bin, "review-ok");
  usePath(t, bin);
  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: repo,
    env: fixture.buildEnv(bin),
    hostCodexHome,
    runtimeCodexHome,
    runtimeHome
  });
  const controller = new AbortController();
  controller.abort(new Error("transfer cancelled before import"));

  await assert.rejects(
    () => backend.transfer({ cwd: repo, sourcePath: transcript, signal: controller.signal }),
    /transfer cancelled before import/
  );
});

test("a non-zero App Server turn becomes a coded backend failure", async (t) => {
  // The backend links the host's auth file into its own Codex home; without that link it
  // fails before Codex is started, with the very code this test expects from a failed turn.
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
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
  usePath(t, bin);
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
