import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { TokenAuthenticator } from "../auth/token-authenticator.js";
import type { ClientTokenRecord } from "../auth/token-authenticator.js";
import type { UploadStore } from "../transfer/upload-store.js";
import type { ReadinessState } from "../backend/readiness-gate.js";

// DNS-rebinding protection: a browser page can reach a loopback port, but only under the
// attacker's own host name.
const ALLOWED_HOSTS = ["127.0.0.1", "localhost", "host.docker.internal"];
// Larger than any prompt a model can use, small enough to bound what one request can make the
// daemon hold in memory and store.
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;

export function createHttpGateway(options: {
  authenticator: TokenAuthenticator;
  createServer: (client: ClientTokenRecord) => McpServer;
  uploadStore?: UploadStore;
  getReadiness?: () => ReadinessState | undefined;
}): Server {
  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rejected = hostRejection(req.headers.host) ?? originRejection(req.headers.origin);
    if (rejected) {
      return reply(res, 403, { jsonrpc: "2.0", error: { code: -32000, message: rejected }, id: null });
    }
    const pathname = routePath(req.url);
    if (pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) return health(res);
    if (pathname === "/mcp" && req.method === "POST") return mcp(req, res);
    if (pathname === "/mcp") return reply(res, 405, { error: "method_not_allowed" });
    if (pathname === "/uploads" && req.method === "POST") return upload(req, res);
    return reply(res, 404, { error: "not_found" });
  };

  const health = (res: ServerResponse): void => {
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
    reply(res, ok ? 200 : 503, { ok, readiness: publicReadiness });
  };

  const mcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Authenticate from the header before reading anything, so a peer without a token cannot
    // make the daemon buffer a body.
    const client = options.authenticator.authenticate(req.headers.authorization);
    if (!client) return reply(res, 401, { error: "unauthorized" });
    const raw = await readBody(req, MAX_MCP_BODY_BYTES);
    if (!raw) return reply(res, 413, { error: "payload_too_large", limitBytes: MAX_MCP_BODY_BYTES });
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return reply(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }
    const server = options.createServer(client);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined } as never);
    try {
      await server.connect(transport as unknown as Transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      logFailure(req, error);
      if (!res.headersSent) {
        reply(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: error instanceof Error ? error.message : "Internal error" }
        });
      }
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  };

  const upload = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const client = options.authenticator.authenticate(req.headers.authorization);
    if (!client) return reply(res, 401, { error: "unauthorized" });
    if (!client.capabilities?.includes("transfer")) return reply(res, 403, { error: "capability_denied" });
    if (!options.uploadStore) return reply(res, 404, { error: "uploads_disabled" });
    try {
      const stored = await options.uploadStore.ingest(client.clientId, req);
      reply(res, 201, { uploadId: stored.uploadId, size: stored.size, expiresAt: stored.expiresAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid upload";
      reply(res, message.includes("too large") ? 413 : 400, { error: "invalid_upload", message });
    }
  };

  return createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      logFailure(req, error);
      if (res.headersSent) return void res.destroy();
      reply(res, 500, { error: "internal_error", message: error instanceof Error ? error.message : "Internal error" });
    });
  });
}

/**
 * The request path as routes compare it, or undefined when the request target is not a path.
 * Letter case and one trailing slash are ignored, as clients could rely on under the router
 * this gateway used to sit behind.
 */
function routePath(target: string | undefined): string | undefined {
  try {
    return new URL(target ?? "/", "http://gateway.invalid").pathname.toLowerCase().replace(/(?<=.)\/$/, "");
  } catch {
    return undefined;
  }
}

/** One line per failed request; the message only, never the request body or its headers. */
function logFailure(req: IncomingMessage, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`codex-companion-mcp ${req.method} ${routePath(req.url) ?? "?"} failed: ${message}`);
}

/** Why the Host header is not acceptable, or undefined when it names an allowed host. */
function hostRejection(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return "Missing Host header";
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return `Invalid Host header: ${hostHeader}`;
  }
  return ALLOWED_HOSTS.includes(hostname) ? undefined : `Invalid Host: ${hostname}`;
}

/**
 * Why the Origin header is not acceptable, or undefined when the request may proceed.
 * Only browsers send Origin, and a page served from anywhere but this machine has no business
 * calling the gateway; MCP clients send none and pass. The MCP specification requires the check.
 * A local origin is a web page (http or https) on one of the hosts the gateway answers to.
 */
function originRejection(originHeader: string | undefined): string | undefined {
  if (originHeader === undefined) return undefined;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return "Invalid Origin";
  }
  const web = origin.protocol === "http:" || origin.protocol === "https:";
  return web && ALLOWED_HOSTS.includes(origin.hostname) ? undefined : "Invalid Origin";
}

/**
 * The whole request body, or undefined once it exceeds `limit` bytes.
 *
 * Reads through listeners rather than `for await`: leaving an async iteration early destroys
 * the request and its socket, and the peer would see a reset instead of the refusal.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > limit) return resolve(undefined);
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (finish: () => void) => {
      req.off("data", onData).off("end", onEnd).off("error", onError);
      finish();
    };
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) settle(() => resolve(undefined));
      else chunks.push(chunk);
    };
    const onEnd = () => settle(() => resolve(Buffer.concat(chunks)));
    const onError = (error: Error) => settle(() => reject(error));
    req.on("data", onData).on("end", onEnd).on("error", onError);
  });
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}
