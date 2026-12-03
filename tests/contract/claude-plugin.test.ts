import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { TokenAuthenticator, hashToken } from "../../src/auth/token-authenticator.js";
import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { WorkspacePolicy } from "../../src/policy/workspace-policy.js";
import { createHttpGateway } from "../../src/server/http-gateway.js";
import { CompanionService } from "../../src/service/companion-service.js";
import { removeAfterTests } from "../support/cleanup.js";

// Claude Code names a plugin's MCP tools after the plugin and its server key
// (`mcp__plugin_<plugin>_<server>__<tool>`), so the prefix is derived from the two manifests.
function pluginToolPrefix(): string {
  const pluginRoot = path.join(process.cwd(), "claude-plugin");
  const plugin = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8")) as { name: string };
  const mcp = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
  return `mcp__plugin_${plugin.name}_${Object.keys(mcp.mcpServers)[0]}__`;
}

function pluginSkills(): Array<{ name: string; content: string }> {
  const skills = path.join(process.cwd(), "claude-plugin", "skills");
  return readdirSync(skills, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      content: readFileSync(path.join(skills, entry.name, "SKILL.md"), "utf8")
    }));
}

test("plugin skills route only through tools the Codex MCP server registers", async (t) => {
  const marketplace = JSON.parse(
    readFileSync(path.join(process.cwd(), ".claude-plugin", "marketplace.json"), "utf8")
  ) as { plugins: Array<{ name: string; source: string }> };
  assert.equal(marketplace.plugins[0]?.name, "codex-mcp");
  assert.equal(marketplace.plugins[0]?.source, "./claude-plugin");

  const root = mkdtempSync(path.join(tmpdir(), "companion-plugin-skills-"));
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  const server = createCompanionMcpServer({
    backend,
    publicRoots: [root],
    service: new CompanionService({ backend, store, policy: new WorkspacePolicy({ hostRoot: root, clientRoots: [root] }) }),
    clientId: "skills"
  });
  const client = new Client({ name: "plugin-skills", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = (await client.listTools()).tools;
  const registered = new Set(listed.map((tool) => tool.name));
  // Tools that only read job state: calling one starts nothing and may be repeated freely.
  const observing = new Set(
    listed.filter((tool) => tool.annotations?.readOnlyHint && tool.annotations.idempotentHint).map((tool) => tool.name)
  );

  const prefix = pluginToolPrefix();
  const skills = pluginSkills();
  assert.ok(skills.length > 0);
  for (const { name, content } of skills) {
    assert.match(content, new RegExp(`^name: ${name}$`, "m"), `${name}: the skill name must match its directory`);
    const tools = content.match(/mcp__[\w-]+/g) ?? [];
    assert.ok(tools.length > 0, `${name} must name the MCP tools it uses`);
    for (const tool of tools) {
      assert.ok(tool.startsWith(prefix), `${name}: ${tool} is not a tool of this plugin's server`);
      assert.ok(registered.has(tool.slice(prefix.length)), `${name}: the server registers no tool ${tool}`);
    }
    if (name !== "transfer") assert.doesNotMatch(content, /Bash\(|node "\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.doesNotMatch(content, /codex-companion\.mjs|\!`/);

    // `allowed-tools` skips the permission prompt. A skill the model can load on its own may
    // skip it only for tools that observe a job; starting one stays a decision of the user,
    // who makes it by typing a skill that is closed to the model.
    if (/^disable-model-invocation: true$/m.test(content)) continue;
    const preApproved = (content.match(/^allowed-tools:\s*(.+)$/m)?.[1] ?? "").split(",").map((tool) => tool.trim());
    for (const tool of preApproved) {
      assert.ok(
        observing.has(tool.slice(prefix.length)),
        `${name} can be loaded by the model and must not pre-approve ${tool}`
      );
    }
  }
  // The skills that were slash commands start jobs or act on a named one: user-typed only.
  for (const name of ["task", "rescue", "review", "adversarial-review", "transfer", "cancel"]) {
    const content = skills.find((skill) => skill.name === name)?.content ?? "";
    assert.match(content, /^disable-model-invocation: true$/m, `${name} must not be invocable by the model`);
  }
});

test("task and status skills fetch a terminal Job result before reporting it", () => {
  const resultTool = `${pluginToolPrefix()}result`;
  const skills = new Map(pluginSkills().map((skill) => [skill.name, skill.content]));
  for (const name of ["task", "status"]) {
    const content = skills.get(name) ?? "";
    const allowedTools = content.match(/^allowed-tools:\s*(.+)$/m)?.[1] ?? "";
    assert.ok(allowedTools.includes(resultTool), `${name} must be permitted to fetch the terminal result`);
    assert.ok(
      content.toLowerCase().includes(`call \`${resultTool}\``.toLowerCase()),
      `${name} must explicitly fetch the result before reporting`
    );
  }
});

test("plugin connector reads a token file and never prints the token", () => {
  // The connector finds its token through the module shared by the plugin's scripts.
  const script = (file: string) => readFileSync(path.join(process.cwd(), "claude-plugin", "scripts", file), "utf8");
  const connector = script("connector.mjs");
  const gatewayClient = script("gateway-client.mjs");
  assert.match(connector, /from "\.\/gateway-client\.mjs"/);
  assert.match(gatewayClient, /CODEX_COMPANION_TOKEN_FILE/);
  for (const content of [connector, gatewayClient]) {
    assert.doesNotMatch(content, /console\.(?:log|error)\([^\n]*token/);
  }
});

test("the package and Claude plugin use one canonical connector implementation", () => {
  const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.equal(pkg.scripts.connector, "node claude-plugin/scripts/connector.mjs");
  assert.equal(existsSync(path.join(process.cwd(), "src", "connector", "main.ts")), false);
});

test("plugin connector rejects invalid timeout and SSE limit configuration at startup", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-connector-config-"));
  removeAfterTests(root);
  const tokenFile = path.join(root, "token");
  writeFileSync(tokenFile, "not-a-real-token\n", { mode: 0o600 });
  for (const [key, value] of [
    ["CODEX_COMPANION_CONNECT_TIMEOUT_MS", "abc"],
    ["CODEX_COMPANION_INACTIVITY_TIMEOUT_MS", "0"],
    ["CODEX_COMPANION_TOTAL_TIMEOUT_MS", "Infinity"],
    ["CODEX_COMPANION_MAX_SSE_EVENT_BYTES", "-1"],
    ["CODEX_COMPANION_URL", "https://example.com/mcp"]
  ] as const) {
    const result = spawnSync(process.execPath, [path.join(process.cwd(), "claude-plugin", "scripts", "connector.mjs")], {
      input: "",
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, CODEX_COMPANION_TOKEN_FILE: tokenFile, [key]: value }
    });
    assert.notEqual(result.status, 0, `${key}=${value} must fail`);
    assert.match(result.stderr, new RegExp(key));
  }
});

test("every token-bearing plugin script rejects a non-local gateway URL", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-local-url-policy-"));
  removeAfterTests(root);
  const configRoot = path.join(root, ".config", "codex-companion");
  mkdirSync(configRoot, { recursive: true });
  const tokenFile = path.join(configRoot, "token");
  writeFileSync(tokenFile, "not-a-real-token\n", { mode: 0o600 });
  const transcript = path.join(root, "session.jsonl");
  writeFileSync(
    transcript,
    `${JSON.stringify({ type: "user", sessionId: "11111111-1111-4111-8111-111111111111" })}\n`
  );
  const invalidUrl = "https://127.0.0.1:1/mcp";
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CODEX_COMPANION_URL: invalidUrl,
    CODEX_COMPANION_TOKEN_FILE: tokenFile
  };

  const upload = spawnSync(
    process.execPath,
    [path.join(process.cwd(), "claude-plugin", "scripts", "upload-transcript.mjs"), transcript],
    { encoding: "utf8", timeout: 5_000, env }
  );
  assert.notEqual(upload.status, 0);
  assert.match(upload.stderr, /CODEX_COMPANION_URL/);

  writeFileSync(path.join(configRoot, "config.json"), JSON.stringify({ stopGateEnabled: true }));
  const stopGate = spawnSync(
    process.execPath,
    [path.join(process.cwd(), "claude-plugin", "scripts", "stop-review-gate-hook.mjs")],
    {
      input: JSON.stringify({ session_id: "local-url-policy", cwd: process.cwd() }),
      encoding: "utf8",
      timeout: 5_000,
      env
    }
  );
  assert.equal(stopGate.status, 0);
  assert.match(stopGate.stderr, /CODEX_COMPANION_URL/);
});

test("SessionStart fails open when the gateway URL is invalid", () => {
  const hook = spawnSync(
    process.execPath,
    [path.join(process.cwd(), "claude-plugin", "scripts", "session-lifecycle-hook.mjs"), "SessionStart"],
    {
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, CODEX_COMPANION_URL: "https://127.0.0.1:1/mcp" }
    }
  );
  assert.equal(hook.status, 0);
  assert.match(hook.stderr, /Codex Companion is unavailable/);
});

test("plugin connector returns a correlated JSON-RPC error when the daemon is unreachable", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-connector-error-"));
  removeAfterTests(root);
  const tokenFile = path.join(root, "token");
  writeFileSync(tokenFile, "not-a-real-token\n", { mode: 0o600 });
  const connector = path.join(process.cwd(), "claude-plugin", "scripts", "connector.mjs");
  const result = spawnSync(process.execPath, [connector], {
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })}\n`,
    encoding: "utf8",
    timeout: 5_000,
    env: {
      ...process.env,
      CODEX_COMPANION_URL: "http://127.0.0.1:1/mcp",
      CODEX_COMPANION_TOKEN_FILE: tokenFile,
      CODEX_COMPANION_CONNECT_TIMEOUT_MS: "100"
    }
  });
  assert.notEqual(result.status, 0);
  const response = JSON.parse(result.stdout.trim()) as { id: number; error: { code: number; message: string } };
  assert.equal(response.id, 7);
  assert.equal(response.error.code, -32000);
  assert.match(response.error.message, /unavailable|failed|timeout/i);
});

test("plugin connector lets status long-poll exceed the base connection timeout", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-connector-wait-"));
  removeAfterTests(root);
  const tokenFile = path.join(root, "token");
  writeFileSync(tokenFile, "not-a-real-token\n", { mode: 0o600 });
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": response headers and first-byte heartbeat\n\n");
    setTimeout(() => {
      response.end(
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: 8, result: { ok: true } })}\n\n`
      );
    }, 1_500);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connector = spawn(process.execPath, [path.join(process.cwd(), "claude-plugin", "scripts", "connector.mjs")], {
    env: {
      ...process.env,
      CODEX_COMPANION_URL: `http://127.0.0.1:${address.port}/mcp`,
      CODEX_COMPANION_TOKEN_FILE: tokenFile,
      CODEX_COMPANION_CONNECT_TIMEOUT_MS: "1000"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const stdout: Buffer[] = [];
  connector.stdout.on("data", (chunk) => stdout.push(chunk));
  connector.stdin.end(`${JSON.stringify({
    jsonrpc: "2.0", id: 8, method: "tools/call",
    params: { name: "status", arguments: { jobId: "00000000-0000-4000-8000-000000000000", waitMs: 2_000 } }
  })}\n`);
  const code = await new Promise<number | null>((resolve) => connector.once("exit", resolve));
  assert.equal(code, 0);
  const response = JSON.parse(Buffer.concat(stdout).toString("utf8").trim()) as {
    id: number;
    result?: { ok?: boolean };
    error?: unknown;
  };
  assert.equal(response.id, 8);
  assert.equal(response.error, undefined);
  assert.equal(response.result?.ok, true);
});

test("Stop gate is installed default-off and bypasses recursive hook invocations", (t) => {
  const hooks = JSON.parse(
    readFileSync(path.join(process.cwd(), "claude-plugin", "hooks", "hooks.json"), "utf8")
  ) as { hooks: { Stop: unknown[] } };
  assert.equal(hooks.hooks.Stop.length, 1);
  const root = mkdtempSync(path.join(tmpdir(), "companion-hook-"));
  removeAfterTests(root);
  const script = path.join(process.cwd(), "claude-plugin", "scripts", "stop-review-gate-hook.mjs");
  const off = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ session_id: "session-off", cwd: process.cwd() }),
    encoding: "utf8",
    env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_COMPANION_URL: "http://127.0.0.1:1/mcp" }
  });
  assert.equal(off.status, 0);
  assert.equal(off.stdout, "");
  mkdirSync(path.join(root, ".config", "codex-companion"), { recursive: true });
  writeFileSync(
    path.join(root, ".config", "codex-companion", "config.json"),
    JSON.stringify({ stopGateEnabled: true })
  );
  const recursive = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ session_id: "session-on", stop_hook_active: true, cwd: process.cwd() }),
    encoding: "utf8",
    env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_COMPANION_URL: "http://127.0.0.1:1/mcp" }
  });
  assert.equal(recursive.status, 0);
  assert.equal(recursive.stdout, "");
  assert.equal(recursive.stderr, "");
});

test("a SIGKILLed Stop hook cannot permanently suppress the next gate", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-hook-kill-"));
  removeAfterTests(root);
  const configRoot = path.join(root, ".config", "codex-companion");
  mkdirSync(configRoot, { recursive: true });
  writeFileSync(path.join(configRoot, "config.json"), JSON.stringify({ stopGateEnabled: true }));
  const tokenFile = path.join(configRoot, "token");
  writeFileSync(tokenFile, "test-token\n", { mode: 0o600 });
  const jobId = "00000000-0000-4000-8000-000000000001";
  let acquireCalls = 0;
  const waitingStatuses: Array<() => void> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: number;
        params: { name: string };
      };
      if (body.params.name === "stop_gate_acquire") {
        acquireCalls += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { job: { jobId, status: "running" }, reused: acquireCalls > 1 } }
        }));
        return;
      }
      if (body.params.name === "status") {
        waitingStatuses.shift()?.();
        return;
      }
      response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.closeAllConnections());
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const script = path.join(process.cwd(), "claude-plugin", "scripts", "stop-review-gate-hook.mjs");
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CODEX_COMPANION_URL: `http://127.0.0.1:${address.port}/mcp`,
    CODEX_COMPANION_TOKEN_FILE: tokenFile
  };
  const input = JSON.stringify({ session_id: "same-session", cwd: process.cwd(), last_assistant_message: "done" });

  const runAndKill = async () => {
    const reachedStatus = new Promise<void>((resolve) => waitingStatuses.push(resolve));
    const child = spawn(process.execPath, [script], { env, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(input);
    await reachedStatus;
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  };
  await runAndKill();
  await runAndKill();
  assert.equal(acquireCalls, 2);

  const content = readFileSync(script, "utf8");
  assert.match(content, /stop_gate_acquire/);
  assert.doesNotMatch(content, /openSync|\.lock/);
});

test("Stop gate hook waits for new job events instead of re-reading the ones it has seen", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-hook-wait-")));
  const workspace = path.join(root, "workspace");
  const configRoot = path.join(root, "home", ".config", "codex-companion");
  mkdirSync(workspace);
  mkdirSync(configRoot, { recursive: true });
  writeFileSync(path.join(configRoot, "config.json"), JSON.stringify({ stopGateEnabled: true }));
  const token = "h".repeat(48);
  const tokenFile = path.join(configRoot, "token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  // One progress event, then a turn that stays running long enough for a re-reading hook to
  // issue hundreds of status calls.
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task(request) {
      request.onProgress?.({ phase: "running", message: "reviewing the turn" });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return { status: 0, threadId: "66666666-6666-4666-8666-666666666666", finalMessage: "ALLOW: nothing blocking", stderr: "", touchedFiles: [], commandExecutions: [] };
    },
    async transfer() { throw new Error("unused"); }
  };
  const store = new JobStore(path.join(root, "state", "jobs.sqlite3"));
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: workspace, clientRoots: [workspace] })
  });
  const app = createHttpGateway({
    authenticator: new TokenAuthenticator([
      { clientId: "hook-client", tokenHash: hashToken(token), enabled: true, capabilities: ["review"] }
    ]),
    createServer: (client) => createCompanionMcpServer({
      backend,
      publicRoots: [workspace],
      service,
      clientId: client.clientId,
      capabilities: ["review"]
    })
  });
  const listener = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  t.after(async () => {
    listener.closeAllConnections();
    listener.close();
    await service.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  let mcpRequests = 0;
  listener.on("request", (request: { method?: string; url?: string }) => {
    if (request.method === "POST" && request.url === "/mcp") mcpRequests += 1;
  });

  const hook = spawn(
    process.execPath,
    [path.join(process.cwd(), "claude-plugin", "scripts", "stop-review-gate-hook.mjs")],
    {
      env: {
        ...process.env,
        HOME: path.join(root, "home"),
        USERPROFILE: path.join(root, "home"),
        CODEX_COMPANION_URL: `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`,
        CODEX_COMPANION_TOKEN_FILE: tokenFile
      },
      stdio: ["pipe", "pipe", "pipe"]
    }
  );
  let stdout = "";
  let stderr = "";
  hook.stdout.on("data", (chunk) => { stdout += chunk; });
  hook.stderr.on("data", (chunk) => { stderr += chunk; });
  hook.stdin.end(JSON.stringify({ session_id: "wait-session", cwd: workspace, last_assistant_message: "done" }));
  const stuck = setTimeout(() => hook.kill(), 30_000);
  const code = await new Promise<number | null>((resolve) => hook.once("close", resolve));
  clearTimeout(stuck);

  assert.deepEqual({ code, stdout, stderr }, { code: 0, stdout: "", stderr: "" });
  // A waiting hook needs a handful of calls (acquire, status per new event, result); one that
  // re-reads the same event issues hundreds while the turn runs.
  assert.ok(mcpRequests <= 6, `hook issued ${mcpRequests} MCP requests for one short job`);
});
