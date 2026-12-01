import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { localGatewayUrl } from "./local-gateway-url.mjs";

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const MAX_WAIT_MS = 14 * 60 * 1_000;
const configRoot = path.join(os.homedir(), ".config", "codex-companion");
const config = readJson(path.join(configRoot, "config.json"), {});
const input = readInput();
const sessionId = String(input.session_id ?? process.env.CLAUDE_SESSION_ID ?? "unknown");

if (
  config.stopGateEnabled !== true ||
  input.stop_hook_active === true ||
  process.env.CODEX_COMPANION_STOP_GATE_ACTIVE === "1" ||
  config.disabledSessions?.includes?.(sessionId)
) {
  process.exit(0);
}

const sessionKey = createHash("sha256").update(sessionId).digest("hex");
try {
  await runGate();
} catch (error) {
  note(`Codex Stop gate skipped: ${safeMessage(error)}`);
}

async function runGate() {
  const cwd = String(input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
  const lastMessage = String(input.last_assistant_message ?? "").slice(0, 20_000);
  const fingerprint = createHash("sha256").update(`${cwd}\0${lastMessage}`).digest("hex");
  const acquired = await callTool("stop_gate_acquire", {
    cwd,
    sessionKey,
    fingerprint,
    prompt: [
      "Act as the final stop gate for this Claude Code turn.",
      "Review the repository state and the previous assistant response for blocker or major correctness, safety, or incomplete-work issues.",
      "Do not modify files. The first line must be exactly ALLOW: <short reason> or BLOCK: <short reason>.",
      lastMessage ? `Previous assistant response:\n${lastMessage}` : ""
    ].filter(Boolean).join("\n\n")
  });
  const jobId = acquired.job?.jobId ?? acquired.jobId;
  if (!jobId) throw new Error("daemon returned no job id");

  const deadline = Date.now() + MAX_WAIT_MS;
  let job;
  // Resume after the last event already returned; without it every call returns at once with
  // the same events and the wait degrades into a tight request loop.
  let afterSeq = 0;
  while (Date.now() < deadline) {
    const status = await callTool("status", { jobId, waitMs: 30_000, afterSeq });
    job = status.job ?? status;
    if (TERMINAL.has(job.status)) break;
    if (Number.isInteger(status.nextSeq)) afterSeq = status.nextSeq;
  }
  if (!job || !TERMINAL.has(job.status)) {
    note(`Codex Stop gate job ${jobId} is still running; inspect it with /codex-mcp:status.`);
    return;
  }
  if (job.status !== "completed") {
    note(`Codex Stop gate job ${jobId} ended as ${job.status}; allowing Claude to stop.`);
    return;
  }
  const resultRecord = await callTool("result", { jobId });
  const text = String(resultRecord.result?.finalMessage ?? resultRecord.result?.reviewText ?? "").trim();
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  if (firstLine.startsWith("ALLOW:")) return;
  const reason = firstLine.startsWith("BLOCK:")
    ? firstLine.slice("BLOCK:".length).trim()
    : "Codex returned an invalid Stop gate verdict; inspect the Job result before stopping.";
  process.stdout.write(`${JSON.stringify({ decision: "block", reason })}\n`);
}

async function callTool(name, args) {
  const inContainer = fs.existsSync("/.dockerenv");
  const url = localGatewayUrl(process.env.CODEX_COMPANION_URL ??
    (inContainer ? "http://host.docker.internal:47831/mcp" : "http://127.0.0.1:47831/mcp"));
  const tokenFile = process.env.CODEX_COMPANION_TOKEN_FILE ?? path.join(configRoot, "token");
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  if (!token) throw new Error("client token is empty");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(35_000)
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`daemon HTTP ${response.status}`);
  const payload = parseResponse(raw, response.headers.get("content-type") ?? "");
  if (payload.error) throw new Error(payload.error.message ?? "MCP tool failed");
  if (payload.result?.isError) {
    throw new Error(payload.result.content?.[0]?.text ?? "MCP tool failed");
  }
  return payload.result?.structuredContent ?? {};
}

function parseResponse(raw, contentType) {
  if (!contentType.includes("text/event-stream")) return JSON.parse(raw);
  const data = raw.split(/\r?\n/).filter((line) => line.startsWith("data:"));
  if (data.length === 0) throw new Error("empty MCP response");
  return JSON.parse(data.at(-1).slice(5).trim());
}

function readInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

function safeMessage(error) {
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
}

function note(message) {
  process.stderr.write(`${message}\n`);
}
