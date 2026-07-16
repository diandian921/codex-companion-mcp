import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const inContainer = fs.existsSync("/.dockerenv");
const url = process.env.CODEX_COMPANION_URL ??
  (inContainer ? "http://host.docker.internal:47831/mcp" : "http://127.0.0.1:47831/mcp");
const tokenFile = process.env.CODEX_COMPANION_TOKEN_FILE ??
  path.join(os.homedir(), ".config", "codex-companion", "token");
const token = fs.readFileSync(tokenFile, "utf8").trim();
if (!token) throw new Error(`Empty Codex Companion token file: ${tokenFile}`);
const timeoutMs = Number(process.env.CODEX_COMPANION_CONNECT_TIMEOUT_MS ?? 5_000);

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

async function forward(line, request) {
  const waitMs = request?.method === "tools/call" && request?.params?.name === "status"
    ? Number(request?.params?.arguments?.waitMs ?? 0)
    : 0;
  const requestTimeoutMs = Math.max(timeoutMs, Number.isFinite(waitMs) ? waitMs + 2_000 : timeoutMs);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json"
    },
    body: line,
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  if (response.status === 202 || response.status === 204) return;
  const body = await response.text();
  if (!response.ok) throw new Error(`gateway returned HTTP ${response.status}: ${body.slice(0, 500)}`);
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      for (const row of event.split(/\r?\n/)) {
        if (row.startsWith("data:")) emit(row.slice(5).trim());
      }
    }
  } else {
    emit(body);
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
