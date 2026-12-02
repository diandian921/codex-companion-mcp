import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import test from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { TokenAuthenticator, hashToken } from "../../src/auth/token-authenticator.js";
import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { createHttpGateway } from "../../src/server/http-gateway.js";
import { UploadStore } from "../../src/transfer/upload-store.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeAfterTests } from "../support/cleanup.js";

test("loopback HTTP gateway requires a bearer token and serves MCP", async (t) => {
  const token = "a".repeat(48);
  const reviewOnlyToken = "b".repeat(48);
  const uploadRoot = mkdtempSync(path.join(tmpdir(), "gateway-uploads-"));
  removeAfterTests(uploadRoot);
  const backend: CodexBackend = {
    async probe() {
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() {
      throw new Error("unused");
    },
    async task() {
      throw new Error("unused");
    },
    async transfer() {
      throw new Error("unused");
    }
  };
  const app = createHttpGateway({
    authenticator: new TokenAuthenticator([
      {
        clientId: "client-a",
        tokenHash: hashToken(token),
        enabled: true,
        capabilities: ["review", "write", "transfer"]
      },
      { clientId: "client-review", tokenHash: hashToken(reviewOnlyToken), enabled: true, capabilities: ["review"] }
    ]),
    uploadStore: new UploadStore({ root: uploadRoot }),
    getReadiness: () => ({
      ready: true, available: true, authenticated: true, compatible: true,
      codexVersion: "0.144.1", supportedVersion: "0.144.1", supportedVersions: ["0.144.1"],
      mode: "strict", backend: "app-server",
      detail: "ChatGPT login active for private@example.invalid"
    }),
    createServer: () => createCompanionMcpServer({ backend, publicRoots: ["/workspace"] })
  });
  const listener = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  t.after(() => listener.close());
  const port = (listener.address() as AddressInfo).port;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);

  const health = await healthResponse(port, "host.docker.internal");
  assert.equal(health.status, 200);
  assert.doesNotMatch(health.body, /private@example|detail/i);
  assert.equal((await healthResponse(port, "attacker.example")).status, 403);

  const unauthorized = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
  });
  assert.equal(unauthorized.status, 401);

  // The MCP endpoint applies the same Host allowlist, answers only POST, and turns a peer
  // without a token away from its headers alone, before any body has arrived.
  const json = { "content-type": "application/json" };
  assert.equal(
    await rawStatus(port, { method: "POST", path: "/mcp", headers: { ...json, host: "attacker.example", authorization: `Bearer ${token}` }, body: "{}" }),
    403
  );
  assert.equal(await rawStatus(port, { method: "GET", path: "/mcp", headers: { authorization: `Bearer ${token}` }, body: "" }), 405);
  assert.equal(await rawStatus(port, { method: "POST", path: "/mcp", headers: { ...json, "content-length": 1024 } }), 401);
  // A browser page states where it comes from; only local origins may talk to the gateway.
  // Clients that are not browsers send no Origin and are unaffected.
  assert.equal(await rawStatus(port, { method: "GET", path: "/healthz", headers: { origin: "https://evil.example" }, body: "" }), 403);
  assert.equal(await rawStatus(port, { method: "GET", path: "/healthz", headers: { origin: "null" }, body: "" }), 403);
  assert.equal(await rawStatus(port, { method: "GET", path: "/healthz", headers: { origin: "app://localhost" }, body: "" }), 403);
  assert.equal(
    await rawStatus(port, { method: "POST", path: "/mcp", headers: { ...json, origin: "https://evil.example", authorization: `Bearer ${token}` }, body: "{}" }),
    403
  );
  assert.equal(await rawStatus(port, { method: "GET", path: "/healthz", headers: { origin: "http://localhost:5173" }, body: "" }), 200);
  // Routes keep matching as loosely as before: HEAD on the health check, a trailing slash, any case.
  assert.equal(await rawStatus(port, { method: "HEAD", path: "/healthz", headers: {}, body: "" }), 200);
  assert.equal(await rawStatus(port, { method: "POST", path: "/MCP/", headers: json, body: "{}" }), 401);
  // A request target that is not a path is an unknown route, not a server error.
  assert.equal(await rawStatus(port, { method: "GET", path: "//", headers: {}, body: "" }), 404);

  // A prompt-sized request passes; an oversized one is refused with a coded JSON answer; and a
  // peer without a token is turned away whatever it sends.
  const call = (paddingBytes: number, authorization?: string) => fetch(url, {
    method: "POST",
    headers: {
      ...(authorization ? { authorization } : {}),
      accept: "application/json, text/event-stream",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "setup", arguments: {}, _meta: { padding: "x".repeat(paddingBytes) } }
    })
  });
  const promptSized = await call(1024 * 1024, `Bearer ${token}`);
  assert.equal(promptSized.status, 200);
  await promptSized.text();
  const oversized = await call(5 * 1024 * 1024, `Bearer ${token}`);
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json() as { error: string }).error, "payload_too_large");
  const anonymousOversized = await call(5 * 1024 * 1024);
  assert.equal(anonymousOversized.status, 401);
  await anonymousOversized.text();
  // The same refusal when the size is only discovered while streaming (no Content-Length).
  const streamedOversized = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (let sent = 0; sent < 5; sent += 1) controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
        controller.close();
      }
    }),
    duplex: "half"
  } as RequestInit);
  assert.equal(streamedOversized.status, 413);
  await streamedOversized.text();

  const anonymousUpload = await fetch(new URL(`http://127.0.0.1:${port}/uploads`), {
    method: "POST",
    headers: { "content-type": "application/x-ndjson" },
    body: '{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111"}\n'
  });
  assert.equal(anonymousUpload.status, 401);
  await anonymousUpload.text();
  const reviewOnlyUpload = await fetch(new URL(`http://127.0.0.1:${port}/uploads`), {
    method: "POST",
    headers: { authorization: `Bearer ${reviewOnlyToken}`, "content-type": "application/x-ndjson" },
    body: '{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111"}\n'
  });
  assert.equal(reviewOnlyUpload.status, 403);
  assert.equal((await reviewOnlyUpload.json() as { error: string }).error, "capability_denied");

  const uploaded = await fetch(new URL(`http://127.0.0.1:${port}/uploads`), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-ndjson" },
    body: '{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111"}\n'
  });
  assert.equal(uploaded.status, 201);
  assert.match(String((await uploaded.json() as { uploadId: string }).uploadId), /^[0-9a-f-]{36}$/);

  // The current protocol revision (2026-07-28) has no handshake: every request carries its
  // version and the client's capabilities in an envelope and repeats version, method and tool
  // name in headers. The same endpoint serves it next to the earlier handshake below.
  const modern = (method: string, params: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...headers
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "modern-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {}
        }
      }
    })
  });
  const discovery = await rpcResult(await modern("server/discover", {}));
  assert.deepEqual(discovery.supportedVersions, ["2026-07-28"]);
  assert.match(String(discovery.instructions), /Codex/);
  const modernCall = await rpcResult(await modern("tools/call", { name: "setup", arguments: {} }, { "mcp-name": "setup" }));
  assert.equal(modernCall.resultType, "complete");
  assert.equal((modernCall.structuredContent as { backend?: string }).backend, "app-server");

  const client = new Client({ name: "http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  t.after(() => client.close());
  await client.connect(transport);
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === "setup"));
});

test("the gateway answers at once, serves each client as itself, and closes under an open subscription", async (t) => {
  const tokens = { alpha: "c".repeat(48), beta: "d".repeat(48) };
  // A tool call that stays silent for a while: `setup` probes the backend before it answers.
  const backend: CodexBackend = {
    async probe() {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
    },
    async review() { throw new Error("unused"); },
    async task() { throw new Error("unused"); },
    async transfer() { throw new Error("unused"); }
  };
  const app = createHttpGateway({
    authenticator: new TokenAuthenticator([
      { clientId: "alpha", tokenHash: hashToken(tokens.alpha), enabled: true, capabilities: ["review"], allowedRoots: ["/alpha"] },
      { clientId: "beta", tokenHash: hashToken(tokens.beta), enabled: true, capabilities: ["review"], allowedRoots: ["/beta"] }
    ]),
    createServer: (client) => createCompanionMcpServer({ backend, publicRoots: client.allowedRoots ?? [] })
  });
  const listener = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  t.after(() => {
    listener.closeAllConnections();
    listener.close();
  });
  const url = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);
  const envelope = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "timing-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {}
  };
  const post = (token: string, message: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message })
  });
  const revisions = {
    earlier: (token: string) => post(token, { id: 1, method: "tools/call", params: { name: "setup", arguments: {} } }),
    current: (token: string) => post(
      token,
      { id: 1, method: "tools/call", params: { name: "setup", arguments: {}, _meta: envelope } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "setup" }
    )
  };

  for (const [revision, call] of Object.entries(revisions)) {
    // The response starts long before the silent tool finishes: a client's connect timeout
    // bounds reaching the gateway, not how long a tool may think.
    const started = Date.now();
    const response = await call(tokens.alpha);
    const headersAfterMs = Date.now() - started;
    assert.ok(headersAfterMs < 500, `${revision} revision: response headers took ${headersAfterMs} ms`);
    // Each token is served by the server built for its own client record.
    const rootsOf = async (answer: Response) =>
      ((await rpcResult(answer)).structuredContent as { allowedRoots?: unknown }).allowedRoots;
    assert.deepEqual(
      { alpha: await rootsOf(response), beta: await rootsOf(await call(tokens.beta)) },
      { alpha: ["/alpha"], beta: ["/beta"] },
      `${revision} revision`
    );
  }

  // A refused request is logged as one bounded line, whatever the client put into it.
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...parts: unknown[]) => void logged.push(parts.map(String).join(" "));
  try {
    const hostile = `x\ncodex-companion-mcp POST /mcp failed: forged line ${"y".repeat(5_000)}`;
    // No Mcp-Name header: the handler refuses the request and reports why, quoting the name.
    const refused = await post(
      tokens.alpha,
      { id: 1, method: "tools/call", params: { name: hostile, arguments: {}, _meta: envelope } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" }
    );
    assert.equal(refused.status, 400);
    await refused.text();
  } finally {
    console.error = originalError;
  }
  assert.equal(logged.length, 1);
  assert.ok(!/[\r\n]/.test(logged[0]!) && logged[0]!.length < 400, `log entry: ${logged[0]!.slice(0, 120)}…`);

  // A client of the current revision keeps a subscription stream open for as long as it lives.
  // Closing the gateway has to end that stream rather than wait for the client to leave.
  const subscription = await post(
    tokens.alpha,
    { id: "listen:0", method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: envelope } },
    { "mcp-protocol-version": "2026-07-28", "mcp-method": "subscriptions/listen" }
  );
  assert.equal(subscription.status, 200);
  const closed = await Promise.race([
    new Promise<string>((resolve) => listener.close(() => resolve("closed"))),
    new Promise<string>((resolve) => setTimeout(() => resolve("still open after 3 s"), 3_000))
  ]);
  await subscription.body?.cancel().catch(() => undefined);
  assert.equal(closed, "closed");
});

/** The JSON-RPC result of a response that is either plain JSON or a server-sent event stream. */
async function rpcResult(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  assert.equal(response.status, 200, text.slice(0, 300));
  const payload = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split(/\r?\n/).filter((line) => line.startsWith("data:")).at(-1)!.slice(5)
    : text;
  const message = JSON.parse(payload) as { result?: Record<string, unknown>; error?: unknown };
  assert.equal(message.error, undefined, payload.slice(0, 300));
  return message.result ?? {};
}

/** Status of one raw request. Without `body` only the headers are sent and the request stays open. */
function rawStatus(
  port: number,
  options: { method: string; path: string; headers: Record<string, string | number>; body?: string }
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: "127.0.0.1", port, method: options.method, path: options.path, headers: options.headers },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
        req.destroy();
      }
    );
    req.once("error", reject);
    req.setTimeout(3_000, () => req.destroy(new Error(`${options.method} ${options.path} got no answer within 3s`)));
    if (options.body === undefined) req.flushHeaders();
    else req.end(options.body);
  });
}

function healthResponse(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/healthz", headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.once("end", () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    req.once("error", reject);
    req.end();
  });
}
