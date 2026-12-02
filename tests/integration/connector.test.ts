import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { TokenAuthenticator, hashToken } from "../../src/auth/token-authenticator.js";
import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { createHttpGateway } from "../../src/server/http-gateway.js";
import { removeAfterTests } from "../support/cleanup.js";

const connectorPath = path.join(process.cwd(), "claude-plugin", "scripts", "connector.mjs");

type Line = { at: number; text: string };

async function withConnector(
  t: import("node:test").TestContext,
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
  env: Record<string, string>,
  onLine: (line: Line) => void
): Promise<{ stdin: NodeJS.WritableStream; done: Promise<void> }> {
  const root = mkdtempSync(path.join(tmpdir(), "connector-"));
  removeAfterTests(root);
  const tokenFile = path.join(root, "token");
  writeFileSync(tokenFile, "y".repeat(40), { mode: 0o600 });

  const server: Server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  const child = spawn(process.execPath, [connectorPath], {
    env: {
      ...process.env,
      CODEX_COMPANION_URL: `http://127.0.0.1:${port}/mcp`,
      CODEX_COMPANION_TOKEN_FILE: tokenFile,
      ...env
    },
    stdio: ["pipe", "pipe", "inherit"]
  });
  t.after(() => child.kill("SIGKILL"));

  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (text) onLine({ at: Date.now(), text });
    }
  });
  const done = once(child, "exit").then(() => undefined);
  return { stdin: child.stdin, done };
}

test("connector forwards SSE events incrementally, not buffered until the stream ends", async (t) => {
  const lines: Line[] = [];
  const gapMs = 250;
  const { stdin } = await withConnector(
    t,
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { first: true } })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n\n`);
        res.end();
      }, gapMs);
    },
    {},
    (line) => lines.push(line)
  );
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);

  await waitFor(() => lines.length >= 2, 5_000);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!.text, /"first":true/);
  assert.match(lines[1]!.text, /"ok":true/);
  // The two events were written ~gapMs apart on the wire; incremental forwarding must preserve
  // that gap. A buffered (response.text) connector would deliver both lines at once.
  assert.ok(lines[1]!.at - lines[0]!.at >= gapMs - 80, `events arrived too close: ${lines[1]!.at - lines[0]!.at}ms`);
});

test("connector aborts on the inactivity timeout while headers arrived promptly", async (t) => {
  const lines: Line[] = [];
  const { stdin } = await withConnector(
    t,
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`);
      // then go silent forever — the inactivity timer must fire.
    },
    { CODEX_COMPANION_INACTIVITY_TIMEOUT_MS: "200", CODEX_COMPANION_CONNECT_TIMEOUT_MS: "2000" },
    (line) => lines.push(line)
  );
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);

  await waitFor(() => lines.some((line) => /inactivity timeout/.test(line.text)), 5_000);
  const error = lines.find((line) => /inactivity timeout/.test(line.text));
  assert.ok(error, `expected an inactivity error, got ${JSON.stringify(lines)}`);
  assert.match(error!.text, /"id":7/);
});

test("connector repeats a message's protocol envelope in the headers the current revision requires", async (t) => {
  const seen = new Map<number, Record<string, string | undefined>>();
  const { stdin } = await withConnector(
    t,
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const { id } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
        const header = (name: string) => req.headers[name] as string | undefined;
        seen.set(id, { version: header("mcp-protocol-version"), method: header("mcp-method"), name: header("mcp-name") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
      });
    },
    {},
    () => undefined
  );
  const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
  const send = (id: number, method: string, params: Record<string, unknown>) =>
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  send(1, "tools/call", { name: "task", arguments: {}, _meta });
  send(2, "tasks/get", { taskId: "11111111-1111-4111-8111-111111111111", _meta });
  send(3, "resources/read", { uri: "skill://delegate/说明.md", _meta });
  send(4, "server/discover", { _meta });
  // A message of an earlier revision has no envelope and gets none of these headers.
  send(5, "tools/call", { name: "task", arguments: {} });
  send(6, "tasks/cancel", { taskId: "11111111-1111-4111-8111-111111111111", _meta });
  // Values a header cannot carry as they are, or that could be mistaken for a wrapped one.
  send(7, "tools/call", { name: " padded ", arguments: {}, _meta });
  send(8, "tools/call", { name: "=?base64?eA==?=", arguments: {}, _meta });

  await waitFor(() => seen.size === 8, 5_000);
  const wrapped = (value: string) => `=?base64?${Buffer.from(value).toString("base64")}?=`;
  assert.deepEqual(
    [6, 7, 8].map((id) => seen.get(id)?.name),
    ["11111111-1111-4111-8111-111111111111", wrapped(" padded "), wrapped("=?base64?eA==?=")]
  );
  for (const id of [6, 7, 8]) seen.delete(id);
  assert.deepEqual(Object.fromEntries(seen), {
    1: { version: "2026-07-28", method: "tools/call", name: "task" },
    2: { version: "2026-07-28", method: "tasks/get", name: "11111111-1111-4111-8111-111111111111" },
    // A value that is not plain ASCII travels base64-wrapped, as the revision specifies.
    3: {
      version: "2026-07-28",
      method: "resources/read",
      name: `=?base64?${Buffer.from("skill://delegate/说明.md").toString("base64")}?=`
    },
    4: { version: "2026-07-28", method: "server/discover", name: undefined },
    5: { version: undefined, method: undefined, name: undefined }
  });
});

test("the connector's routing headers satisfy the real gateway for every method that needs one", async (t) => {
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  // The gateway is never listening itself: the connector's target hands each request to it.
  const gateway = createHttpGateway({
    authenticator: new TokenAuthenticator([
      { clientId: "bridge", tokenHash: hashToken("y".repeat(40)), enabled: true, capabilities: ["review"] }
    ]),
    createServer: () => createCompanionMcpServer({ backend, publicRoots: ["/workspace"] })
  });
  t.after(() => gateway.close());
  const answers = new Map<number, { result?: { resultType?: string }; error?: { code: number } }>();
  const { stdin } = await withConnector(
    t,
    (req, res) => void gateway.emit("request", req, res),
    {},
    (line) => {
      const message = JSON.parse(line.text) as { id?: number; result?: { resultType?: string }; error?: { code: number } };
      if (typeof message.id === "number") answers.set(message.id, message);
    }
  );
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "bridge-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {}
  };
  // One request per method whose name header the gateway cross-checks against the body.
  const requests: Array<[string, Record<string, unknown>]> = [
    ["tools/call", { name: "setup", arguments: {} }],
    ["prompts/get", { name: "none" }],
    ["resources/read", { uri: "skill://none/SKILL.md" }],
    ["tasks/get", { taskId: "11111111-1111-4111-8111-111111111111" }],
    ["tasks/update", { taskId: "11111111-1111-4111-8111-111111111111", inputResponses: {} }],
    ["tasks/cancel", { taskId: "11111111-1111-4111-8111-111111111111" }]
  ];
  requests.forEach(([method, params], index) => {
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: index + 1, method, params: { ...params, _meta } })}\n`);
  });

  await waitFor(() => answers.size === requests.length, 10_000);
  // -32020 is the gateway's "headers and body disagree": no request may be refused for its headers.
  const HEADER_MISMATCH = -32020;
  assert.deepEqual(
    requests.map((_request, index) => answers.get(index + 1)?.error?.code === HEADER_MISMATCH),
    requests.map(() => false)
  );
  assert.equal(answers.get(1)?.result?.resultType, "complete");
});

test("keep-alive frames do not count as progress, except on a subscription", async (t) => {
  const lines: Line[] = [];
  const closedByConnector = new Set<number>();
  const { stdin } = await withConnector(
    t,
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const { id } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
        res.writeHead(200, { "content-type": "text/event-stream" });
        // Nothing but the transport's keep-alive, well inside the inactivity window.
        const keepAlive = setInterval(() => res.write(": keepalive\n\n"), 50);
        res.on("close", () => {
          clearInterval(keepAlive);
          closedByConnector.add(id);
        });
      });
    },
    { CODEX_COMPANION_INACTIVITY_TIMEOUT_MS: "400" },
    (line) => lines.push(line)
  );
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "status" } })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "subscriptions/listen", params: {} })}\n`);

  await waitFor(() => lines.some((line) => /inactivity timeout/.test(line.text)), 5_000);
  // Well past the window: the silent tool call was given up, the subscription was not.
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(lines.map((line) => (JSON.parse(line.text) as { id: number }).id), [1]);
  assert.deepEqual([...closedByConnector], [1]);
});

test("connector lets go of an open request when its client cancels it or goes away", async (t) => {
  // Every request is answered with a stream that never ends, as a subscription is.
  const open = new Set<number>();
  const lines: Line[] = [];
  const { stdin, done } = await withConnector(
    t,
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number };
        if (message.id === undefined) return void res.writeHead(202).end();
        const { id } = message;
        open.add(id);
        res.on("close", () => open.delete(id));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": stream open\n\n");
      });
    },
    {},
    (line) => lines.push(line)
  );
  const send = (message: Record<string, unknown>) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  send({ id: 1, method: "subscriptions/listen", params: {} });
  send({ id: 2, method: "tools/call", params: { name: "status" } });
  await waitFor(() => open.size === 2, 5_000);

  // A cancelled request is dropped at the gateway too, and gets no answer of its own.
  send({ method: "notifications/cancelled", params: { requestId: 2 } });
  await waitFor(() => !open.has(2), 3_000);
  assert.deepEqual([...open], [1]);

  // A client that closes the connector's input asks for nothing more. Its subscription would
  // stay open for ever, so the connector ends it and exits instead of holding on to it.
  stdin.end();
  const exited = await Promise.race([
    done.then(() => "exited"),
    new Promise<string>((resolve) => setTimeout(() => resolve("still running after 3 s"), 3_000))
  ]);
  assert.equal(exited, "exited");
  await waitFor(() => open.size === 0, 3_000);
  assert.deepEqual(lines.map((line) => line.text), []);
});

test("a request made before the client closed its input is still answered", async (t) => {
  // A command that pipes one request in closes its side at once and then reads the answer.
  const lines: Line[] = [];
  const { stdin, done } = await withConnector(
    t,
    (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": accepted\n\n");
      setTimeout(() => res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 8, result: { ok: true } })}\n\n`), 300);
    },
    {},
    (line) => lines.push(line)
  );
  stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "status" } })}\n`);
  await done;
  await waitFor(() => lines.length > 0, 3_000);
  assert.deepEqual(lines.map((line) => JSON.parse(line.text)), [{ jsonrpc: "2.0", id: 8, result: { ok: true } }]);
});

test("connector hands a protocol error from the gateway to the client as it is", async (t) => {
  const lines: Line[] = [];
  const { stdin } = await withConnector(
    t,
    (req, res) => {
      req.resume();
      // The current revision reports protocol errors with a JSON-RPC body under an HTTP error status.
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: -32601, message: "Method not found" } }));
    },
    {},
    (line) => lines.push(line)
  );
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "foo/bar", params: {} })}\n`);

  await waitFor(() => lines.length === 1, 5_000);
  assert.deepEqual(JSON.parse(lines[0]!.text), {
    jsonrpc: "2.0",
    id: 4,
    error: { code: -32601, message: "Method not found" }
  });
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
