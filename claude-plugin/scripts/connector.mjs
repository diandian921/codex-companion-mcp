import readline from "node:readline";

import { ensureOwnDaemon, gatewaySetup, readToken, revokedMessage } from "./gateway-client.mjs";

const setup = gatewaySetup();
const { url } = setup;
if (setup.ownDaemon) {
  try {
    await ensureOwnDaemon(setup);
  } catch (error) {
    process.stderr.write(`Codex Companion: ${error.message}\n`);
    process.exit(1);
  }
}
// Read again whenever the plugin's own daemon has to be started anew (see forward).
let token = readToken(setup);

// Three independent bounds, per the native-tasks design:
//   connect  — time to receive response headers (first byte);
//   inactivity — max silence between chunks once streaming (reset by every SSE chunk /
//                request-liveness heartbeat, so a long tool call stays alive);
//   total    — hard ceiling on the whole request that heartbeats can never lift.
const connectTimeoutMs = positiveIntegerEnv("CODEX_COMPANION_CONNECT_TIMEOUT_MS", 5_000, 1, 600_000);
const inactivityTimeoutMs = positiveIntegerEnv("CODEX_COMPANION_INACTIVITY_TIMEOUT_MS", 60_000, 1, 600_000);
const totalTimeoutMs = positiveIntegerEnv("CODEX_COMPANION_TOTAL_TIMEOUT_MS", 30 * 60_000, 1, 24 * 60 * 60_000);
// Guardrail against a peer that streams a single event without a delimiter forever.
const maxPendingBytes = positiveIntegerEnv(
  "CODEX_COMPANION_MAX_SSE_EVENT_BYTES",
  8 * 1024 * 1024,
  1_024,
  64 * 1024 * 1024
);

// A subscription is a stream the gateway keeps open for as long as the client listens.
const isSubscription = (request) => request?.method === "subscriptions/listen";

// Requests still waiting for the gateway, by JSON-RPC id: how to give each one up, and whether
// it would otherwise stay open for ever.
const inFlight = new Map();
// Thrown by a request the client itself gave up; such a request gets no answer.
const DROPPED = Symbol("dropped by the client");

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
// A client that closes its side of the pipe sends nothing more, but it may still be reading: a
// request it already made is answered, as for a command that pipes one request in. Only what
// would never end by itself is given up, so that the process can exit once the rest is done.
input.on("close", () => {
  for (const { drop, endless } of inFlight.values()) if (endless) drop();
});
input.on("line", (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch (error) {
    emitError(null, `Invalid JSON-RPC input: ${error.message}`);
    return;
  }
  // Each message travels as its own HTTP request, so the gateway cannot connect a cancellation
  // to the request it names. Giving up that request here closes its connection, which does.
  if (request?.method === "notifications/cancelled") inFlight.get(request.params?.requestId)?.drop();
  void forward(line, request).catch((error) => {
    if (error === DROPPED) return;
    emitError(request?.id ?? null, `Codex Companion unavailable: ${error.message}`);
    if (request?.method === "initialize") {
      process.exitCode = 1;
      input.close();
    }
  });
});

async function forward(line, request) {
  const controller = new AbortController();
  let dropped = false;
  const tracked = request?.id !== undefined && request?.method !== undefined;
  if (tracked) {
    inFlight.set(request.id, {
      endless: isSubscription(request),
      drop: () => {
        dropped = true;
        controller.abort();
      }
    });
  }
  try {
    try {
      return await exchange(line, request, controller);
    } catch (error) {
      // The plugin's own daemon proved who it is before the token was sent, so refusing it means
      // the token this session holds was revoked. A token rotated since, as the message below
      // asks, is the one to use now; a refused request reached nothing, so it is sent again.
      if (!dropped && setup.ownDaemon && error.status === 401) {
        const current = readToken(setup);
        if (current === token) throw new Error(revokedMessage(setup));
        token = current;
        return await exchange(line, request, controller);
      }
      // The plugin's own daemon exits when idle. Nothing listening means the request reached no
      // one, so after starting the daemon again it can be sent once more.
      if (dropped || !setup.ownDaemon || !error.unreachable) throw error;
      await ensureOwnDaemon(setup);
      token = readToken(setup);
      return await exchange(line, request, controller);
    }
  } catch (error) {
    throw dropped ? DROPPED : error;
  } finally {
    if (tracked) inFlight.delete(request.id);
  }
}

async function exchange(line, request, controller) {
  let reason = "";
  const abort = (why) => { reason = why; controller.abort(); };

  // Connect/first-byte timer: only covers the wait for response headers.
  let connectTimer = setTimeout(() => abort(`connect timeout after ${connectTimeoutMs}ms`), connectTimeoutMs);
  // Total-execution ceiling: armed for the whole request; heartbeats never extend it.
  const totalTimer = setTimeout(() => abort(`total timeout after ${totalTimeoutMs}ms`), totalTimeoutMs);
  let inactivityTimer;
  const armInactivity = () => {
    clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => abort(`inactivity timeout after ${inactivityTimeoutMs}ms`), inactivityTimeoutMs);
  };

  try {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...envelopeHeaders(request)
        },
        body: line,
        signal: controller.signal
      });
    } catch (error) {
      if (controller.signal.aborted) throw new Error(reason || "request aborted");
      throw Object.assign(new Error(error.message), { unreachable: error.cause?.code === "ECONNREFUSED" });
    }
    clearTimeout(connectTimer);
    connectTimer = undefined;

    if (response.status === 202 || response.status === 204) return;

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      const body = await response.text();
      // A protocol error arrives as a JSON-RPC error under an HTTP error status; it is the
      // answer to this request and goes to the client as it is. Anything else is the gateway
      // failing.
      if (!response.ok && !isJsonRpcError(body)) {
        throw Object.assign(new Error(`gateway returned HTTP ${response.status}: ${body.slice(0, 500)}`), { status: response.status });
      }
      emit(body);
      return;
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`gateway returned HTTP ${response.status}: ${body.slice(0, 500)}`);
    }

    // Incremental SSE: decode and forward each event the moment it completes, keeping only the
    // trailing partial event in memory so a 30-minute call never accumulates full SSE history.
    armInactivity();
    // The gateway's transport keeps every stream warm with comment frames. They show that the
    // connection lives, not that the request makes progress, so only real events (and one
    // still arriving) count as activity. A subscription is the exception: it is meant to stay
    // quiet until something changes.
    const quietByDesign = isSubscription(request);
    const decoder = new TextDecoder("utf8");
    let pending = "";
    try {
      for await (const chunk of response.body) {
        let active = quietByDesign;
        pending += decoder.decode(chunk, { stream: true });
        let boundary;
        while ((boundary = nextBoundary(pending)).index >= 0) {
          if (emitSseEvent(pending.slice(0, boundary.index))) active = true;
          pending = pending.slice(boundary.index + boundary.length);
        }
        if (pending !== "" && !pending.startsWith(":")) active = true;
        if (active) armInactivity();
        // Bound only the unfinished record. One network chunk may legitimately contain many
        // complete small events and must be drained before applying the single-event limit.
        if (Buffer.byteLength(pending) > maxPendingBytes) {
          throw new Error("SSE event exceeded the maximum buffered size");
        }
      }
    } catch (error) {
      throw new Error(controller.signal.aborted ? reason || "stream aborted" : error.message);
    }
    pending += decoder.decode();
    if (pending.trim()) emitSseEvent(pending);
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(inactivityTimer);
    clearTimeout(totalTimer);
  }
}

// Earliest SSE record boundary — "\n\n" (len 2) or "\r\n\r\n" (len 4), whichever comes first.
function nextBoundary(buffer) {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { index: crlf, length: 4 };
  if (lf >= 0) return { index: lf, length: 2 };
  return { index: -1, length: 0 };
}

function emitSseEvent(rawEvent) {
  const data = rawEvent
    .split(/\r?\n/)
    .filter((row) => row.startsWith("data:"))
    .map((row) => row.slice(5).replace(/^ /, ""))
    .join("\n");
  if (data) emit(data);
  return Boolean(data);
}

// Which field of a request's params the Mcp-Name header repeats, per method. The table is the
// protocol's (SEP-2243, with the task methods of the tasks extension); the MCP SDK keeps the
// same one as MCP_NAME_HEADER_SOURCE, and a gateway built on it rejects a request whose header
// is missing.
const NAME_HEADER_SOURCE = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
  "tasks/get": "taskId",
  "tasks/update": "taskId",
  "tasks/cancel": "taskId"
};

// The 2026-07-28 protocol revision puts its version in every message and requires an HTTP
// request to repeat it, with the method and the name it addresses, in headers. A message of an
// earlier revision carries no such envelope and gets no extra headers.
function envelopeHeaders(request) {
  const version = request?.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (typeof version !== "string" || typeof request.method !== "string") return {};
  const field = Object.hasOwn(NAME_HEADER_SOURCE, request.method) ? NAME_HEADER_SOURCE[request.method] : undefined;
  const name = field === undefined ? undefined : request.params[field];
  return {
    "mcp-protocol-version": version,
    "mcp-method": request.method,
    ...(typeof name === "string" ? { "mcp-name": headerValue(name) } : {})
  };
}

// A header value must be plain ASCII without surrounding whitespace; the revision wraps
// anything else, and anything that already looks wrapped, as base64 of its UTF-8 bytes.
function headerValue(value) {
  const plain = value !== "" && value === value.trim() && /^[\t\x20-\x7e]*$/.test(value) &&
    !(value.startsWith("=?base64?") && value.endsWith("?="));
  return plain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function isJsonRpcError(body) {
  try {
    const message = JSON.parse(body);
    return message?.jsonrpc === "2.0" && typeof message.error === "object" && message.error !== null;
  } catch {
    return false;
  }
}

function emitError(id, message) {
  process.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message }
  })}\n`);
}

function emit(json) {
  if (!json || json === "[DONE]") return;
  const parsed = JSON.parse(json);
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  }
}

function positiveIntegerEnv(key, fallback, minimum, maximum) {
  const raw = process.env[key];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${key} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}
