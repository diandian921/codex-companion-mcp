import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { AppServerBackend } from "../../src/backend/app-server/app-server-backend.js";
import type { CodexHome } from "../../src/backend/codex-backend.js";
import { canSymlink, removeAfterTests, SYMLINKS_UNAVAILABLE } from "../support/cleanup.js";

const LEDGER = "external_agent_session_imports.json";

// The vendored fake Codex keeps its record of imported sessions in the Codex home it was
// started with, so where that record appears shows which home a run really used.
async function importOnce(t: TestContext, codexHome: CodexHome | undefined) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-codex-home-choice-")));
  removeAfterTests(root);
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const hostCodexHome = path.join(root, "host-codex");
  const runtimeCodexHome = path.join(root, "runtime-codex");
  for (const directory of [repo, bin, hostCodexHome]) mkdirSync(directory);
  writeFileSync(path.join(hostCodexHome, "auth.json"), "{}\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const transcript = path.join(repo, "session.jsonl");
  writeFileSync(transcript, '{"type":"user","sessionId":"codex-home-choice","message":{"content":"hello"}}\n');
  const fixture = await import(pathToFileURL(path.join(
    process.cwd(), "vendor/openai-codex-plugin-cc/tests/fake-codex-fixture.mjs"
  )).href) as { installFakeCodex(dir: string, behavior: string): void; buildEnv(dir: string): NodeJS.ProcessEnv };
  fixture.installFakeCodex(bin, "review-ok");
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: repo,
    // The daemon's own environment names no Codex home: the choice must come from the request.
    env: { ...fixture.buildEnv(bin), CODEX_HOME: undefined },
    hostCodexHome,
    runtimeCodexHome,
    runtimeHome: path.join(root, "runtime-home")
  });
  const result = await backend.transfer({ cwd: repo, sourcePath: transcript, ...(codexHome ? { codexHome } : {}) });
  assert.match(result.threadId, /\S/);
  return {
    host: existsSync(path.join(hostCodexHome, LEDGER)),
    isolated: existsSync(path.join(runtimeCodexHome, LEDGER)),
    isolatedHomeCreated: existsSync(runtimeCodexHome)
  };
}

test("a run for a local client uses the host's Codex home and leaves the isolated one alone", async (t) => {
  assert.deepEqual(await importOnce(t, "host"), { host: true, isolated: false, isolatedHomeCreated: false });
});

test("a run that names no Codex home uses the isolated one", async (t) => {
  // The isolated home holds a link to the host's sign-in.
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  assert.deepEqual(await importOnce(t, undefined), { host: false, isolated: true, isolatedHomeCreated: true });
});
