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
      }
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
