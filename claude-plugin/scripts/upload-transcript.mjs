import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { localGatewayUrl } from "./local-gateway-url.mjs";

const source = resolveSource(process.argv[2]);
const inContainer = fs.existsSync("/.dockerenv");
const uploadUrl = localGatewayUrl(
  process.env.CODEX_COMPANION_URL ??
    (inContainer ? "http://host.docker.internal:47831/mcp" : "http://127.0.0.1:47831/mcp"),
  "/uploads"
);
const tokenFile = process.env.CODEX_COMPANION_TOKEN_FILE ??
  path.join(os.homedir(), ".config", "codex-companion", "token");
const token = fs.readFileSync(tokenFile, "utf8").trim();
const response = await fetch(uploadUrl, {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/x-ndjson" },
  body: fs.createReadStream(source),
  duplex: "half"
});
const body = await response.text();
if (!response.ok) throw new Error(`Transcript upload failed (HTTP ${response.status}): ${body.slice(0, 300)}`);
const result = JSON.parse(body);
process.stdout.write(`${JSON.stringify({ uploadId: result.uploadId })}\n`);

function resolveSource(explicit) {
  if (explicit) return path.resolve(explicit);
  const sessionId = process.env.CLAUDE_SESSION_ID;
  if (!sessionId || !/^[0-9a-f-]+$/i.test(sessionId)) {
    throw new Error("Pass the Claude transcript path or provide CLAUDE_SESSION_ID.");
  }
  const root = path.join(os.homedir(), ".claude", "projects");
  const matches = walk(root).filter((file) => path.basename(file) === `${sessionId}.jsonl`);
  if (matches.length !== 1) throw new Error(`Expected one transcript for session ${sessionId}, found ${matches.length}.`);
  return matches[0];
}

function walk(directory) {
  const output = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...walk(target));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) output.push(target);
  }
  return output;
}
