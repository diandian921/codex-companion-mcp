import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const inContainer = fs.existsSync("/.dockerenv");
const url = gatewayUrl(process.env.CODEX_COMPANION_URL ??
  (inContainer ? "http://host.docker.internal:47831/mcp" : "http://127.0.0.1:47831/mcp"));
const tokenFile = process.env.CODEX_COMPANION_TOKEN_FILE ??
  path.join(os.homedir(), ".config", "codex-companion", "token");
const token = fs.readFileSync(tokenFile, "utf8").trim();
if (!token) throw new Error(`Empty Codex Companion token file: ${tokenFile}`);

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

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch (error) {
    emitError(null, `Invalid JSON-RPC input: ${error.message}`);
    return;
  }
  void forward(line, request).catch((error) => {
    emitError(request?.id ?? null, `Codex Companion unavailable: ${error.message}`);
    if (request?.method === "initialize") {
      process.exitCode = 1;
      input.close();
    }
  });
});

async function forward(line) {
  const controller = new AbortController();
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
          "content-type": "application/json"
        },
        body: line,
        signal: controller.signal
      });
    } catch (error) {
      throw new Error(controller.signal.aborted ? reason || "request aborted" : error.message);
    }
    clearTimeout(connectTimer);
    connectTimer = undefined;

    if (response.status === 202 || response.status === 204) return;

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      const body = await response.text();
      if (!response.ok) throw new Error(`gateway returned HTTP ${response.status}: ${body.slice(0, 500)}`);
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
    const decoder = new TextDecoder("utf8");
    let pending = "";
    try {
      for await (const chunk of response.body) {
        armInactivity();
        pending += decoder.decode(chunk, { stream: true });
        let boundary;
        while ((boundary = nextBoundary(pending)).index >= 0) {
          emitSseEvent(pending.slice(0, boundary.index));
          pending = pending.slice(boundary.index + boundary.length);
        }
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

function gatewayUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("CODEX_COMPANION_URL must be a valid local gateway URL.");
  }
  const allowedHosts = new Set(["127.0.0.1", "localhost", "host.docker.internal"]);
  if (
    parsed.protocol !== "http:" ||
    !allowedHosts.has(parsed.hostname) ||
    parsed.pathname !== "/mcp" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "CODEX_COMPANION_URL must be http://127.0.0.1[:port]/mcp, " +
      "http://localhost[:port]/mcp, or http://host.docker.internal[:port]/mcp."
    );
  }
  return parsed.href;
}
