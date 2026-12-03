import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { TokenAuthenticator, hashToken } from "../../src/auth/token-authenticator.js";
import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { createHttpGateway } from "../../src/server/http-gateway.js";
import { UploadStore } from "../../src/transfer/upload-store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("loopback HTTP gateway requires a bearer token and serves MCP", async (t) => {
  const token = "a".repeat(48);
  const reviewOnlyToken = "b".repeat(48);
  const uploadRoot = mkdtempSync(path.join(tmpdir(), "gateway-uploads-"));
  t.after(() => rmSync(uploadRoot, { recursive: true, force: true }));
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

  const client = new Client({ name: "http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  t.after(() => client.close());
  await client.connect(transport as unknown as Transport);
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === "setup"));
});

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
