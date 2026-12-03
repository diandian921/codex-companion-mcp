import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, type AuthInfo, type McpServer } from "@modelcontextprotocol/server";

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
  createServer: (client: ClientTokenRecord) => McpServer | Promise<McpServer>;
  uploadStore?: UploadStore;
  getReadiness?: () => ReadinessState | undefined;
  // Answers `/healthz?proof=<nonce>` with a proof that this daemon holds a client's token,
  // computed without revealing it. A client checks it before it sends the token anywhere.
  proveIdentity?: (nonce: string) => string | undefined;
}): Server {
  // The SDK handler serves the current protocol revision and, statelessly, the earlier ones,
  // building one server per request. It never authenticates: the client this gateway verified
  // reaches the factory as pass-through auth information.
  const handler = createMcpHandler(
    (ctx) => {
      const client = ctx.authInfo?.extra?.client as ClientTokenRecord | undefined;
      if (!client) throw new Error("An MCP request reached the server factory without an authenticated client.");
      return options.createServer(client);
    },
    {
      // Always answer as a stream. Left to choose, the handler holds a current-revision
      // response back until the tool has something to say, and a client would have to count a
      // silent tool's thinking time against its connect timeout.
      responseMode: "sse",
      onerror: (error) => console.error(`codex-companion-mcp MCP handler: ${logLine(error)}`)
    }
  );
  const serveMcp = toNodeHandler(handler, {
    onerror: (error) => console.error(`codex-companion-mcp MCP adapter: ${logLine(error)}`)
  });

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rejected = hostRejection(req.headers.host) ?? originRejection(req.headers.origin);
    if (rejected) {
      return reply(res, 403, { jsonrpc: "2.0", error: { code: -32000, message: rejected }, id: null });
    }
    const pathname = routePath(req.url);
    if (pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) return health(req, res);
    if (pathname === "/mcp" && req.method === "POST") return mcp(req, res);
    if (pathname === "/mcp") return reply(res, 405, { error: "method_not_allowed" });
    if (pathname === "/uploads" && req.method === "POST") return upload(req, res);
    return reply(res, 404, { error: "not_found" });
  };

  const health = (req: IncomingMessage, res: ServerResponse): void => {
    const nonce = new URL(req.url ?? "/", "http://gateway.invalid").searchParams.get("proof");
    const proof = nonce && /^[0-9a-f]{32,128}$/.test(nonce) ? options.proveIdentity?.(nonce) : undefined;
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
    reply(res, ok ? 200 : 503, { ok, readiness: publicReadiness, ...(proof ? { proof } : {}) });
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
    // The bearer token itself stays behind: the factory needs the client record, not the secret.
    const auth: AuthInfo = { token: "", clientId: client.clientId, scopes: [], extra: { client } };
    (req as IncomingMessage & { auth?: AuthInfo }).auth = auth;
    // IncomingMessage declares its optional members as `T | undefined`, which the adapter's
    // structural request type does not spell out under exactOptionalPropertyTypes.
    sendHeadersAtOnce(res);
    await serveMcp(req as Parameters<typeof serveMcp>[0], res, body);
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

  const server = createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      logFailure(req, error);
      if (res.headersSent) return void res.destroy();
      reply(res, 500, { error: "internal_error", message: error instanceof Error ? error.message : "Internal error" });
    });
  });
  // A subscription stream of the current revision stays open for as long as its client lives,
  // and a listener only finishes closing once its connections have ended. So closing the
  // gateway first ends the handler's exchanges; waiting for "close" to do it would wait forever.
  const closeListener = server.close.bind(server);
  server.close = (callback) => {
    // Once the streams have ended their connections sit idle; drop those too, or the
    // listener waits out each one's keep-alive.
    void handler.close().finally(() => server.closeIdleConnections());
    return closeListener(callback);
  };
  return server;
}

/**
 * Send the response headers as soon as they are set instead of with the first body chunk, so
 * the client learns that the gateway accepted the request before the tool produces anything.
 */
function sendHeadersAtOnce(res: ServerResponse): void {
  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  res.writeHead = ((...args: unknown[]) => {
    const written = writeHead(...args);
    res.flushHeaders();
    return written;
  }) as typeof res.writeHead;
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
  console.error(`codex-companion-mcp ${req.method} ${routePath(req.url) ?? "?"} failed: ${logLine(error)}`);
}

/**
 * An error message as one bounded log line. Messages can quote what a client sent (a tool
 * name, a task id), so line breaks and length are not left to the client.
 */
export function logLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 300);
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
