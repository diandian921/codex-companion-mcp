import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AppServerBackend } from "../../src/backend/app-server/app-server-backend.js";
import { contractProblem } from "../../src/backend/readiness-gate.js";
import { canSymlink, removeAfterTests, SYMLINKS_UNAVAILABLE } from "../support/cleanup.js";

test("the readiness probe finds Codex installed the way npm installs it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-probe-version-"));
  removeAfterTests(root);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  // npm puts a script on POSIX and a `codex.cmd` launcher for it on Windows; Windows finds the
  // launcher only through a shell. This Codex only answers the version question.
  writeFileSync(path.join(bin, "codex"), '#!/usr/bin/env node\nconsole.log("codex-cli 0.144.1");\n', { mode: 0o755 });
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "%~dp0codex" %*\r\n`);
  }
  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: root,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
    hostCodexHome: path.join(root, "host-codex"),
    runtimeCodexHome: path.join(root, "runtime-codex"),
    runtimeHome: path.join(root, "runtime-home")
  });

  // Whatever the sign-in turns out to be, the version is what the installed Codex reports.
  const probe = await backend.probe();
  assert.equal(probe.codexVersion, "0.144.1", probe.detail);
});

// A Codex that answers only what the probe asks, in the shapes Codex 0.172.0 gives: the
// methods its `app-server generate-json-schema` lists in ClientRequest.json, and an App Server
// whose `config/read` reports the given MCP servers and plugins. Every start is recorded with
// the arguments and Codex home it was given.
function contractCodex(t: TestContext, options: {
  methods: string[] | "no-schema";
  mcpServers?: Record<string, { enabled: boolean }>;
  plugins?: Record<string, { enabled: boolean }>;
  // A Codex that keeps the apps of the account whatever it is told.
  ignoresAppsSwitch?: boolean;
}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-probe-contract-")));
  removeAfterTests(root);
  const bin = path.join(root, "bin");
  const hostCodexHome = path.join(root, "host-codex");
  mkdirSync(bin);
  mkdirSync(hostCodexHome);
  writeFileSync(path.join(hostCodexHome, "auth.json"), "{}\n");
  const log = path.join(root, "starts.jsonl");
  const config = {
    model: null,
    mcp_servers: Object.fromEntries(Object.entries(options.mcpServers ?? {}).map(([name, { enabled }]) => [
      name, { command: "echo", args: [], environment_id: "local", enabled, tool_timeout_sec: null }
    ])),
    plugins: options.plugins ?? {}
  };
  writeFileSync(path.join(bin, "codex"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, home: process.env.CODEX_HOME ?? null }) + "\\n");`,
    'if (args[0] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0); }',
    'if (args[0] === "app-server" && args[1] === "--help") process.exit(0);',
    'if (args[0] === "app-server" && args[1] === "generate-json-schema") {',
    `  const methods = ${JSON.stringify(options.methods)};`,
    '  if (methods === "no-schema") { console.error("unrecognized subcommand"); process.exit(2); }',
    '  const out = path.resolve(args[args.indexOf("--out") + 1]);',
    "  fs.writeFileSync(path.join(out, \"ClientRequest.json\"), JSON.stringify({ title: \"ClientRequest\", oneOf: methods.map((method) => ({",
    "    type: \"object\", required: [\"id\", \"method\", \"params\"],",
    "    properties: { id: { $ref: \"#/definitions/RequestId\" }, method: { enum: [method], type: \"string\" } }",
    "  })) }));",
    "  process.exit(0);",
    "}",
    'if (args[0] !== "app-server") process.exit(1);',
    `const config = ${JSON.stringify(config)};`,
    // Like Codex 0.172.0: a scalar setting given with -c replaces the file's, so the apps switch holds.
    `const apps = ${JSON.stringify(!options.ignoresAppsSwitch)} && args.includes("features.apps=false") ? { apps: false } : {};`,
    'require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {',
    "  const message = JSON.parse(line);",
    "  if (message.id === undefined) return;",
    "  const result = message.method === \"initialize\" ? { userAgent: \"fake\" }",
    "    : message.method === \"account/read\" ? { account: { type: \"chatgpt\", email: \"probe@example.invalid\" }, requiresOpenaiAuth: true }",
    "    : message.method === \"config/read\" ? { config: { ...config, features: apps }, origins: {} }",
    "    : undefined;",
    "  process.stdout.write(JSON.stringify(result === undefined",
    "    ? { id: message.id, error: { code: -32601, message: \"unknown method\" } }",
    "    : { id: message.id, result }) + \"\\n\");",
    "});"
  ].join("\n"), { mode: 0o755 });
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "%~dp0codex" %*\r\n`);
  }
  // The vendored client looks for Codex on the daemon's own PATH before it starts one with the
  // environment it is given, so this Codex has to come first on both.
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const backend = new AppServerBackend({
    projectRoot: process.cwd(),
    probeCwd: root,
    env: { ...process.env, CODEX_HOME: undefined },
    hostCodexHome,
    runtimeCodexHome: path.join(root, "runtime-codex"),
    runtimeHome: path.join(root, "runtime-home")
  });
  const starts = () => readFileSync(log, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; home: string | null });
  return { backend, starts, hostCodexHome, runtimeCodexHome: path.join(root, "runtime-codex") };
}

// Every method the vendored client calls, as Codex 0.172.0 lists them all.
const ALL_METHODS = [
  "initialize", "account/read", "config/read", "thread/start", "thread/name/set", "review/start",
  "turn/interrupt", "thread/resume", "turn/start", "externalAgentConfig/import", "thread/list"
];

test("the probe names the app-server methods each kind of operation needs and Codex lacks", async (t) => {
  const { backend } = contractCodex(t, {
    methods: ALL_METHODS.filter((method) => method !== "review/start" && method !== "externalAgentConfig/import")
  });
  const probe = await backend.probe({ codexHome: "host" });
  assert.equal(probe.authenticated, true, probe.detail);
  assert.deepEqual(probe.contract, {
    missingMethods: { review: ["review/start"], full: ["review/start", "externalAgentConfig/import"] }
  });
});

test("a Codex that cannot describe its methods leaves them unchecked rather than missing", async (t) => {
  const { backend } = contractCodex(t, { methods: "no-schema" });
  const probe = await backend.probe({ codexHome: "host" });
  assert.equal(probe.contract?.missingMethods, undefined);
  assert.match(probe.contract?.unchecked?.join(" ") ?? "", /did not describe its app-server methods/);
});

test("the probe reports downstream MCP servers and plugins left switched on in the isolated home", async (t) => {
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  const { backend, starts, runtimeCodexHome } = contractCodex(t, {
    methods: ALL_METHODS,
    mcpServers: { docs: { enabled: true }, off: { enabled: false } },
    plugins: { "helper@market": { enabled: true } }
  });
  const probe = await backend.probe({ codexHome: "isolated" });
  assert.deepEqual(probe.contract, {
    mcpServers: ["docs", "off"],
    missingMethods: { review: [], full: [] },
    enabledDownstream: ["MCP server docs", "plugin helper@market"]
  });
  // Codex is asked the way a job starts it: in the isolated home, with the settings that are
  // meant to switch downstream servers off.
  const appServers = starts().filter((start) => start.args[0] === "app-server" && start.args[1] !== "--help");
  assert.ok(appServers.length > 0);
  assert.deepEqual([...new Set(appServers.map((start) => start.home))], [runtimeCodexHome]);
  assert.ok(appServers.some((start) => start.args.includes("mcp_servers={}")));
});

test("the host's own home is not held to the isolated home's rule", async (t) => {
  const { backend } = contractCodex(t, { methods: ALL_METHODS, mcpServers: { docs: { enabled: true } } });
  const probe = await backend.probe({ codexHome: "host" });
  assert.deepEqual(probe.contract, { missingMethods: { review: [], full: [] } });
});

test("the probe refuses an isolated home whose Codex keeps the apps of the account", async (t) => {
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  const { backend, starts } = contractCodex(t, { methods: ALL_METHODS, ignoresAppsSwitch: true });
  const probe = await backend.probe({ codexHome: "isolated" });
  assert.equal(probe.contract?.appsSwitchedOn, true);
  assert.deepEqual(probe.contract?.enabledDownstream, []);
  assert.match(contractProblem(probe.contract, "review") ?? "", /apps of the signed-in account.*features\.apps=false/);
  assert.ok(starts().some((start) => start.args.includes("features.apps=false")));
});
