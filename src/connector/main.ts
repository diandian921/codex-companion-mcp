import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

export async function runConnector(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = new URL(env.CODEX_COMPANION_URL ?? defaultUrl());
  const tokenPath = env.CODEX_COMPANION_TOKEN_FILE ??
    path.join(os.homedir(), ".config", "codex-companion", "token");
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!token) throw new Error(`Empty Codex Companion token file: ${tokenPath}`);

  const local = new StdioServerTransport();
  const remote = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  local.onmessage = (message) => void remote.send(message);
  remote.onmessage = (message) => void local.send(message);
  local.onerror = (error) => console.error(`local transport: ${error.message}`);
  remote.onerror = (error) => console.error(`remote transport: ${error.message}`);
  local.onclose = () => void remote.close();
  remote.onclose = () => void local.close();
  await remote.start();
  await local.start();
}

function defaultUrl(): string {
  return process.env.DOCKER_CONTAINER === "1"
    ? "http://host.docker.internal:47831/mcp"
    : "http://127.0.0.1:47831/mcp";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runConnector().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
