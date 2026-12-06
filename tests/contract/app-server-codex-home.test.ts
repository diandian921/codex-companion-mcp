import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { AppServerBackend } from "../../src/backend/app-server/app-server-backend.js";
import type { CodexHome } from "../../src/backend/codex-backend.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { createWorkerExecutor } from "../../src/jobs/worker-supervisor.js";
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

// A Codex that notes, for every start, the Codex home it was given, and then runs the fake.
async function recordingCodex(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-codex-home-record-")));
  removeAfterTests(root);
  const repo = path.join(root, "repo");
  const fake = path.join(root, "fake");
  const bin = path.join(root, "bin");
  const hostCodexHome = path.join(root, "host-codex");
  const runtimeCodexHome = path.join(root, "runtime-codex");
  for (const directory of [repo, fake, bin, hostCodexHome]) mkdirSync(directory);
  writeFileSync(path.join(hostCodexHome, "auth.json"), "{}\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const fixture = await import(pathToFileURL(path.join(
    process.cwd(), "vendor/openai-codex-plugin-cc/tests/fake-codex-fixture.mjs"
  )).href) as { installFakeCodex(dir: string, behavior: string): void };
  fixture.installFakeCodex(fake, "review-ok");
  const log = path.join(root, "starts.jsonl");
  // Written the way the fixture writes the fake: a script without an extension.
  writeFileSync(path.join(bin, "codex"), [
    "#!/usr/bin/env node",
    'const { appendFileSync } = require("node:fs");',
    'const { spawnSync } = require("node:child_process");',
    // A version the probe accepts, so that it goes on to start Codex.
    'if (process.argv[2] === "--version") { console.log("codex-cli 0.144.1"); process.exit(0); }',
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME ?? null }) + "\\n");`,
    `const run = spawnSync(process.execPath, [${JSON.stringify(path.join(fake, "codex"))}, ...process.argv.slice(2)], { stdio: "inherit" });`,
    "process.exit(run.status ?? 1);"
  ].join("\n"), { mode: 0o755 });
  // Without a shell that runs such a script (a worker has none), Windows looks for a launcher
  // it knows by extension, and would otherwise find whatever real Codex is further on PATH.
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "%~dp0codex" %*\r\n`);
  }
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const backend = {
    projectRoot: process.cwd(),
    probeCwd: repo,
    hostCodexHome,
    runtimeCodexHome,
    runtimeHome: path.join(root, "runtime-home")
  };
  // The Codex starts so far, other than a look at its help.
  const starts = () => readFileSync(log, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; home: string | null })
    .filter((start) => start.args[1] !== "--help");
  const homes = () => starts().map((start) => start.home);
  return { root, repo, hostCodexHome, runtimeCodexHome, backend, homes, starts };
}

for (const codexHome of ["host", "isolated"] as const) {
  test(`probe, review, task and transfer all start Codex with the ${codexHome} home they are asked for`, async (t) => {
    if (codexHome === "isolated" && !canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
    const { repo, hostCodexHome, runtimeCodexHome, backend: options, homes } = await recordingCodex(t);
    const backend = new AppServerBackend({ ...options, env: { ...process.env, CODEX_HOME: undefined } });
    const transcript = path.join(repo, "session.jsonl");
    writeFileSync(transcript, '{"type":"user","sessionId":"codex-home-record","message":{"content":"hello"}}\n');

    const probe = await backend.probe({ codexHome });
    assert.equal(probe.codexVersion, "0.144.1", probe.detail);
    const probed = homes().length;
    assert.ok(probed > 0, "the probe started Codex");
    await backend.review({ cwd: repo, target: { type: "uncommittedChanges" }, codexHome });
    await backend.task({ cwd: repo, prompt: "look", readOnly: true, codexHome });
    await backend.transfer({ cwd: repo, sourcePath: transcript, codexHome });

    const expected = codexHome === "host" ? hostCodexHome : runtimeCodexHome;
    const seen = homes();
    assert.ok(seen.length >= 4, `App Server started ${seen.length} times`);
    assert.deepEqual([...new Set(seen)], [expected]);
  });
}

test("a job keeps its Codex home on the way through the worker process", async (t) => {
  const { root, repo, hostCodexHome, backend, homes } = await recordingCodex(t);
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  t.after(() => store.close());
  const job = store.create({
    ownerClientId: "mine", tool: "task", repoRoot: repo,
    input: { cwd: repo, prompt: "look", readOnly: true, codexHome: "host" }
  });
  const execute = createWorkerExecutor({ workerEntry: path.join(process.cwd(), "src", "jobs", "worker-main.ts"), backend });
  const execution = await execute(job, new AbortController().signal, () => undefined);
  assert.equal((execution.result as { status?: number }).status, 0);
  assert.deepEqual([...new Set(homes())], [hostCodexHome]);
});

test("a task given MCP servers starts the isolated Codex with each one switched back on by name", async (t) => {
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  const { repo, backend: options, starts } = await recordingCodex(t);
  const backend = new AppServerBackend({ ...options, env: { ...process.env, CODEX_HOME: undefined } });
  await backend.task({ cwd: repo, prompt: "fix it", mcpServers: ["docs", "search-2"] });
  await backend.task({ cwd: repo, prompt: "fix it" });
  await backend.task({ cwd: repo, prompt: "fix it", codexHome: "host", mcpServers: ["docs"] });
  const [granted, plain, host] = starts().filter((start) => start.args[0] === "app-server");
  // After the settings that switch every downstream server off, so that only these come back.
  assert.deepEqual(granted?.args, [
    "app-server", "-c", "mcp_servers={}", "-c", "plugins={}", "-c", "features.apps=false",
    "-c", "mcp_servers.docs.enabled=true", "-c", "mcp_servers.docs.default_tools_approval_mode=approve",
    "-c", "mcp_servers.search-2.enabled=true", "-c", "mcp_servers.search-2.default_tools_approval_mode=approve"
  ]);
  assert.deepEqual(plain?.args, ["app-server", "-c", "mcp_servers={}", "-c", "plugins={}", "-c", "features.apps=false"]);
  // The host's own Codex already has the host's servers; nothing is added to it.
  assert.deepEqual(host?.args, ["app-server"]);
});

test("the vendored client refuses an MCP server name that is not a plain config key", async () => {
  const { CodexAppServerClient } = await import(pathToFileURL(path.join(
    process.cwd(), "vendor/openai-codex-plugin-cc/plugins/codex/scripts/lib/app-server.mjs"
  )).href) as { CodexAppServerClient: { connect(cwd: string, options: Record<string, unknown>): Promise<unknown> } };
  for (const name of ["a.b", "a b", "$(touch x)", "a=b"]) {
    await assert.rejects(
      CodexAppServerClient.connect(process.cwd(), {
        disableBroker: true,
        env: { ...process.env, CODEX_COMPANION_DISABLE_DOWNSTREAM_MCP: "1", CODEX_COMPANION_ENABLE_MCP_SERVERS: name }
      }),
      /Invalid MCP server name/
    );
  }
});
