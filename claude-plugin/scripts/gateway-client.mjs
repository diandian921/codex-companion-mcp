// Where the plugin's scripts find the daemon and the token to show it, and, when the plugin runs
// a daemon of its own, how they make sure it is running and is really theirs.
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { localGatewayUrl } from "./local-gateway-url.mjs";

const CONFIG_ROOT = path.join(os.homedir(), ".config", "codex-companion");
/** The token of the host user's own client, issued by the daemon the plugin starts. */
export const LOCAL_TOKEN_FILE = path.join(CONFIG_ROOT, "local-token");
const STARTUP_TIMEOUT_MS = 30_000;

/**
 * The daemon to talk to and the token to show it.
 *
 * A token set up by hand or by `install` is used as it is. Without one, on the host, the plugin
 * runs a daemon of its own (`ownDaemon`), which issues the host user's token to `local-token`.
 */
export function gatewaySetup(env = process.env) {
  const inContainer = fs.existsSync("/.dockerenv");
  const url = localGatewayUrl(env.CODEX_COMPANION_URL ??
    (inContainer ? "http://host.docker.internal:47831/mcp" : "http://127.0.0.1:47831/mcp"));
  const setUpToken = env.CODEX_COMPANION_TOKEN_FILE ?? path.join(CONFIG_ROOT, "token");
  const ownDaemon = !env.CODEX_COMPANION_TOKEN_FILE && !inContainer && !fs.existsSync(setUpToken) &&
    ["127.0.0.1", "localhost"].includes(url.hostname) && env.CODEX_COMPANION_AUTOSTART !== "0" &&
    // A daemon the service manager runs is the one to use; a second one would compete with it.
    !fs.existsSync(path.join(os.homedir(), "Library", "LaunchAgents", "com.local.codex-companion-mcp.plist"));
  return { inContainer, url, ownDaemon, tokenFile: ownDaemon ? LOCAL_TOKEN_FILE : setUpToken };
}

/** The token, or an error that says where it was looked for. */
export function readToken(setup) {
  let token = "";
  try {
    token = fs.readFileSync(setup.tokenFile, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!token) throw new Error(`No Codex Companion token in ${setup.tokenFile}.`);
  return token;
}

/**
 * Make sure the plugin's own daemon is running, starting it if nothing answers, and that what
 * answers is that daemon. The token is shown to nothing that cannot prove it holds the token's
 * hash, so a program that took the port first learns nothing.
 */
export async function ensureOwnDaemon(setup, env = process.env) {
  const verdict = await check(setup);
  if (verdict === "ours") return;
  if (verdict === "other") throw new Error(notOurs(setup));
  const launcher = spawn(process.execPath, [path.join(import.meta.dirname, "start-daemon.mjs"), setup.url.port || "80"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env
  });
  launcher.unref();
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const now = await check(setup);
    if (now === "ours") return;
    // Something answers that is not ours: it took the port, and ours cannot listen.
    if (now === "other" && fs.existsSync(setup.tokenFile)) throw new Error(notOurs(setup));
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const log = path.join(env.CODEX_COMPANION_STATE_ROOT ?? path.join(os.homedir(), ".codex-companion"), "logs", "daemon.log");
  throw new Error(`The Codex Companion daemon did not start within ${STARTUP_TIMEOUT_MS / 1_000} s; see ${log}.`);
}

/** Whether nothing answers on the daemon's port, our daemon does, or something else does. */
async function check(setup) {
  const nonce = randomBytes(16).toString("hex");
  const health = localGatewayUrl(setup.url.href, "/healthz");
  health.searchParams.set("proof", nonce);
  let body;
  try {
    const response = await fetch(health, { signal: AbortSignal.timeout(5_000) });
    body = await response.json().catch(() => ({}));
  } catch {
    return "none";
  }
  let token;
  try {
    token = readToken(setup);
  } catch {
    return "other";
  }
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  const expected = createHmac("sha256", hash).update(nonce).digest("hex");
  return body?.proof === expected ? "ours" : "other";
}

/**
 * What to tell the user when the plugin's own daemon refuses the host user's token: having
 * proved who it is, it refuses only a token that was revoked, which it does not issue again.
 */
export function revokedMessage(setup, env = process.env) {
  const cli = path.join(import.meta.dirname, "..", "runtime", "dist", "cli", "main.js");
  // The daemon keeps its clients in its state root; the command must reach the same one.
  const stateRoot = env.CODEX_COMPANION_STATE_ROOT
    ? ` with CODEX_COMPANION_STATE_ROOT=${env.CODEX_COMPANION_STATE_ROOT} set`
    : "";
  return "This computer's Codex Companion token (client local) was revoked. To enable it again, run" +
    `${stateRoot}: node "${cli}" token rotate local "${setup.tokenFile}" --profile=local --max-active=2 ` +
    "--capabilities=review,write,transfer,host_transfer_path . To keep the plugin from starting its daemon " +
    "instead, set CODEX_COMPANION_AUTOSTART=0.";
}

function notOurs(setup) {
  return `Something else answers on port ${setup.url.port || "80"} and cannot prove it is your Codex Companion ` +
    "daemon; your token is not sent to it. Stop that program, or set CODEX_COMPANION_URL to another port.";
}
