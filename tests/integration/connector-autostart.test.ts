import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { JobStore } from "../../src/jobs/job-store.js";
import { stopProcessTree } from "../../src/platform/process-tree.js";
import { removeAfterTests } from "../support/cleanup.js";

const scripts = path.join(process.cwd(), "claude-plugin", "scripts");
const IDLE_MS = 3_000;

async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

const setupRequest = (id: number) => `${JSON.stringify({
  jsonrpc: "2.0", id, method: "tools/call",
  params: {
    name: "setup", arguments: {},
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "autostart-test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {}
    }
  }
})}\n`;
type Answer = { id?: number; result?: { structuredContent?: { profile?: string } }; error?: { message: string } };

// A host with no daemon running and nothing set up: a home of its own, a free port, and no Codex
// on PATH. The plugin's own daemon, if started, exits soon after its last request.
async function host(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-autostart-")));
  removeAfterTests(home);
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: [path.dirname(process.execPath), path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    CODEX_COMPANION_URL: `http://127.0.0.1:${port}/mcp`,
    CODEX_COMPANION_STATE_ROOT: path.join(home, "state"),
    CODEX_COMPANION_IDLE_EXIT_MS: String(IDLE_MS)
  };
  const localToken = path.join(home, ".config", "codex-companion", "local-token");
  const answers = async () => fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5_000) }).then(() => true, () => false);
  const gone = async () => {
    const deadline = Date.now() + IDLE_MS * 5;
    while (Date.now() < deadline && await answers()) await new Promise((resolve) => setTimeout(resolve, 250));
    return !(await answers());
  };
  // Whatever was started goes idle and exits; wait for it, so that its files can be removed.
  t.after(gone);

  // One request through a fresh connector, answered or refused.
  async function setup(extra: NodeJS.ProcessEnv = {}) {
    const connector = spawn(process.execPath, [path.join(scripts, "connector.mjs")], { env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    connector.stdout.on("data", (chunk) => { stdout += chunk; });
    connector.stderr.on("data", (chunk) => { stderr += chunk; });
    connector.stdin.end(setupRequest(1));
    const code = await new Promise<number | null>((resolve) => connector.once("exit", resolve));
    const line = stdout.trim().split("\n").at(-1);
    return { code, stderr, answer: line ? JSON.parse(line) as Answer : undefined };
  }

  // A connector that stays, as one does for a whole session.
  function session() {
    const connector = spawn(process.execPath, [path.join(scripts, "connector.mjs")], {
      env, stdio: ["pipe", "pipe", "pipe"], detached: true
    }) as ChildProcessWithoutNullStreams;
    t.after(() => {
      if (connector.exitCode === null) stopProcessTree(connector.pid!, true);
    });
    const waiting = new Map<number, (answer: Answer) => void>();
    let buffer = "";
    connector.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const answer = JSON.parse(buffer.slice(0, index)) as Answer;
        buffer = buffer.slice(index + 1);
        waiting.get(answer.id!)?.(answer);
      }
    });
    let next = 1;
    return {
      connector,
      call: (): Promise<Answer> => new Promise((resolve) => {
        const id = next++;
        waiting.set(id, resolve);
        connector.stdin.write(setupRequest(id));
      })
    };
  }
  return { home, env, port, localToken, answers, gone, setup, session };
}

test("without a daemon or a token, the connector starts the plugin's own daemon for the host user", async (t) => {
  const { home, localToken, answers, gone, setup } = await host(t);
  assert.equal(await answers(), false);

  const first = await setup();
  assert.equal(first.answer?.result?.structuredContent?.profile, "local", first.stderr || JSON.stringify(first.answer));
  // Its token is the host user's own, kept apart from a token that was set up by hand.
  assert.equal(existsSync(localToken), true);
  assert.equal(existsSync(path.join(home, ".config", "codex-companion", "token")), false);

  // Left without requests, it exits by itself.
  assert.equal(await gone(), true);
});

test("a session keeps working after the plugin's daemon went idle and exited", async (t) => {
  const { gone, session } = await host(t);
  const { call } = session();
  assert.equal((await call()).result?.structuredContent?.profile, "local");
  assert.equal(await gone(), true);
  // The next call finds nothing listening, starts the daemon again and is answered.
  const later = await call();
  assert.equal(later.result?.structuredContent?.profile, "local", JSON.stringify(later));
});

test("the plugin's daemon outlives the session that started it", async (t) => {
  const { answers, session } = await host(t);
  const { connector, call } = session();
  assert.equal((await call()).result?.structuredContent?.profile, "local");
  // The client ends the session's whole process tree, as it may.
  stopProcessTree(connector.pid!, true);
  await new Promise<void>((resolve) => connector.once("exit", () => resolve()));
  assert.equal(await answers(), true);
});

for (const tokenAlready of [true, false]) {
  test(`the host user's token is never sent to another program on the port${tokenAlready ? "" : ", even one there before the daemon"}`, async (t) => {
    const { port, localToken, setup } = await host(t);
    if (tokenAlready) {
      mkdirSync(path.dirname(localToken), { recursive: true });
      writeFileSync(localToken, `${"x".repeat(43)}\n`);
    }
    // Something that answers every request as a healthy daemon would.
    const seen: string[] = [];
    const impostor = createHttpServer((req, res) => {
      seen.push(req.headers.authorization ?? "");
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, proof: "0".repeat(64) }));
    });
    await new Promise<void>((resolve) => impostor.listen(port, "127.0.0.1", resolve));
    t.after(() => {
      impostor.closeAllConnections();
      impostor.close();
    });

    const refused = await setup();
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /cannot prove it is your Codex Companion daemon/);
    const token = existsSync(localToken) ? readFileSync(localToken, "utf8").trim() : undefined;
    assert.deepEqual(seen.filter((header) => header.length > 0), [], `the impostor received ${seen.join(", ")} (token ${token})`);
  });
}

test("a transcript upload finds the host user's token", async (t) => {
  const { home, env, setup } = await host(t);
  assert.equal((await setup()).answer?.result?.structuredContent?.profile, "local");
  const transcript = path.join(home, "session.jsonl");
  writeFileSync(transcript, '{"type":"user","sessionId":"77777777-7777-4777-8777-777777777777"}\n');
  const upload = spawn(process.execPath, [path.join(scripts, "upload-transcript.mjs"), transcript], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  upload.stdout.on("data", (chunk) => { stdout += chunk; });
  upload.stderr.on("data", (chunk) => { stderr += chunk; });
  assert.equal(await new Promise((resolve) => upload.once("exit", resolve)), 0, stderr);
  assert.match(JSON.parse(stdout.trim()).uploadId, /\S/);
});

test("a revoked host user's token stays revoked, and the connector says how to enable it again", async (t) => {
  const { env, localToken, setup, session } = await host(t);
  const { call } = session();
  assert.equal((await call()).result?.structuredContent?.profile, "local");
  // The plugin's own command line, as the user runs it.
  const cli = (...args: string[]) => execFileSync(process.execPath, [path.join(scripts, "..", "runtime", "dist", "cli", "main.js"), ...args], { env, encoding: "utf8" });
  cli("token", "revoke", "local");

  // A session already running learns it on its next call, and a new one when it starts; the
  // token is not issued anew, whether the daemon is still running or is started again.
  const told = [(await call()).error?.message ?? "", (await setup()).answer?.error?.message ?? ""];
  for (const refused of told) {
    assert.match(refused, /was revoked/);
    assert.match(refused, /CODEX_COMPANION_AUTOSTART=0/);
  }

  // What it says to run enables it again, for the session that was told as for a new one.
  const command = told[0]!.match(/token rotate local "([^"]+)"((?: --[a-z-]+=\S+)+)/);
  assert.ok(command, told[0]);
  assert.equal(command[1], localToken);
  cli("token", "rotate", "local", command[1]!, ...command[2]!.trim().split(" "));
  // With what the daemon itself gives the host user's client, at once and not only after the
  // daemon's next start.
  const store = new JobStore(path.join(env.CODEX_COMPANION_STATE_ROOT!, "jobs.sqlite3"));
  const local = store.listClients().find((record) => record.clientId === "local");
  store.close();
  assert.deepEqual(
    { enabled: local?.enabled, profile: local?.profile, capabilities: local?.capabilities, maxActiveJobs: local?.maxActiveJobs },
    { enabled: true, profile: "local", capabilities: ["review", "write", "transfer", "host_transfer_path"], maxActiveJobs: 2 }
  );
  assert.equal((await call()).result?.structuredContent?.profile, "local");
  assert.equal((await setup()).answer?.result?.structuredContent?.profile, "local");
});

test("a host that is set up otherwise gets no daemon from the plugin", async (t) => {
  for (const [why, prepare] of [
    ["a token set up by hand or by install", (home: string) => {
      mkdirSync(path.join(home, ".config", "codex-companion"), { recursive: true });
      writeFileSync(path.join(home, ".config", "codex-companion", "token"), `${"t".repeat(43)}\n`);
      return {};
    }],
    // Named outright, even a token that is not there yet: whoever named it set the daemon up.
    ["a token file named outright", (home: string) => ({ CODEX_COMPANION_TOKEN_FILE: path.join(home, "named-token") })],
    ["a gateway that is not on this host", () => ({ CODEX_COMPANION_URL: "http://host.docker.internal:9/mcp" })],
    ["a service that runs the daemon", (home: string) => {
      mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(path.join(home, "Library", "LaunchAgents", "com.local.codex-companion-mcp.plist"), "<plist/>\n");
      return {};
    }],
    ["the start turned off", () => ({ CODEX_COMPANION_AUTOSTART: "0" })]
  ] as const) {
    const { home, answers, setup } = await host(t);
    const result = await setup(prepare(home));
    assert.equal(result.answer?.result, undefined, why);
    assert.equal(await answers(), false, why);
    assert.equal(existsSync(path.join(home, ".config", "codex-companion", "local-token")), false, why);
  }
});
