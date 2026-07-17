import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { TokenAuthenticator } from "../auth/token-authenticator.js";
import type { ClientTokenRecord } from "../auth/token-authenticator.js";
import type { UploadStore } from "../transfer/upload-store.js";
import type { ReadinessState } from "../backend/readiness-gate.js";

export function createHttpGateway(options: {
  authenticator: TokenAuthenticator;
  createServer: (client: ClientTokenRecord) => McpServer;
  uploadStore?: UploadStore;
  getReadiness?: () => ReadinessState | undefined;
}) {
  const app = createMcpExpressApp({
    host: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost", "host.docker.internal"]
  });

  app.get("/healthz", (_req: ExpressRequest, res: ExpressResponse) => {
    const readiness = options.getReadiness?.();
    const ok = options.getReadiness ? readiness?.ready === true : true;
    const publicReadiness = readiness
      ? {
          ready: readiness.ready,
          available: readiness.available,
          authenticated: readiness.authenticated,
          compatible: readiness.compatible,
          codexVersion: readiness.codexVersion,
          supportedVersion: readiness.supportedVersion,
          mode: readiness.mode,
          ...(readiness.compatibilityWarning ? { compatibilityWarning: readiness.compatibilityWarning } : {}),
          backend: readiness.backend
        }
      : { ready: false };
    return res.status(ok ? 200 : 503).json({ ok, readiness: publicReadiness });
  });
  app.post("/mcp", async (req: ExpressRequest, res: ExpressResponse) => {
    const client = options.authenticator.authenticate(req.header("authorization"));
    if (!client) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const server = options.createServer(client);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined } as never);
    try {
      await server.connect(transport as unknown as Transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: error instanceof Error ? error.message : "Internal error" }
        });
      }
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
  app.post("/uploads", async (req: ExpressRequest, res: ExpressResponse) => {
    const client = options.authenticator.authenticate(req.header("authorization"));
    if (!client) return void res.status(401).json({ error: "unauthorized" });
    if (!client.capabilities?.includes("transfer")) {
      return void res.status(403).json({ error: "capability_denied" });
    }
    if (!options.uploadStore) return void res.status(404).json({ error: "uploads_disabled" });
    try {
      const upload = await options.uploadStore.ingest(client.clientId, req);
      res.status(201).json({ uploadId: upload.uploadId, size: upload.size, expiresAt: upload.expiresAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid upload";
      res.status(message.includes("too large") ? 413 : 400).json({ error: "invalid_upload", message });
    }
  });
  app.all("/mcp", (_req: ExpressRequest, res: ExpressResponse) =>
    res.status(405).json({ error: "method_not_allowed" })
  );
  return app;
}

type ExpressRequest = IncomingMessage & {
  body?: unknown;
  header(name: string): string | undefined;
};

type ExpressResponse = ServerResponse & {
  status(code: number): ExpressResponse;
  json(body: unknown): ExpressResponse;
};
