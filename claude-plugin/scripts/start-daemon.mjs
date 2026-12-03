// Starts the daemon this plugin carries, for a host that has no service keeping one running,
// and exits. The connector starts this script rather than the daemon itself: a process started
// directly by the connector is ended with the session's process tree, while one whose parent
// has already exited is not.
//
// Usage: node start-daemon.mjs <port>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { LOCAL_TOKEN_FILE } from "./gateway-client.mjs";

const port = process.argv[2];
if (!/^\d+$/.test(port ?? "")) throw new Error("Usage: start-daemon.mjs <port>");

const runtime = path.join(import.meta.dirname, "..", "runtime");
const stateRoot = process.env.CODEX_COMPANION_STATE_ROOT ?? path.join(os.homedir(), ".codex-companion");
// Only sandboxed clients use the workspace, and a daemon started this way serves the host user's
// own client. Its workspace is a directory of its own, so that it starts on a machine without one.
const workspace = process.env.CODEX_COMPANION_WORKSPACE ?? path.join(stateRoot, "workspace");
const logs = path.join(stateRoot, "logs");
fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
fs.mkdirSync(logs, { recursive: true, mode: 0o700 });

const log = fs.openSync(path.join(logs, "daemon.log"), "a", 0o600);
const daemon = spawn(process.execPath, [path.join(runtime, "dist", "server", "main.js")], {
  cwd: runtime,
  detached: true,
  stdio: ["ignore", log, log],
  windowsHide: true,
  env: {
    ...process.env,
    CODEX_COMPANION_PROJECT_ROOT: runtime,
    CODEX_COMPANION_STATE_ROOT: stateRoot,
    CODEX_COMPANION_WORKSPACE: workspace,
    CODEX_COMPANION_PORT: port,
    // A daemon nobody keeps running exits after a quarter of an hour without work.
    CODEX_COMPANION_IDLE_EXIT_MS: process.env.CODEX_COMPANION_IDLE_EXIT_MS ?? String(15 * 60_000),
    CODEX_COMPANION_LOCAL_TOKEN_FILE: LOCAL_TOKEN_FILE
  }
});
daemon.unref();
fs.closeSync(log);
