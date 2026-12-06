import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { renderLaunchAgent, writeLaunchAgent } from "../deploy/launch-agent.js";
import { doctor } from "../server/doctor-report.js";
import { ensureClientToken, generateClientToken, revokeClientToken } from "../server/client-tokens.js";
import { parseDaemonConfig } from "../server/config.js";
import { allowsUnvalidatedVersion, type CompatibilityMode } from "../backend/readiness-gate.js";
import { parseCapabilities, parseMcpServers, parseProfile } from "../auth/token-authenticator.js";
import { PROXY_ENV_NAMES } from "../jobs/worker-supervisor.js";

const LABEL = "com.local.codex-companion-mcp";
const uid = process.getuid?.() ?? 0;
const domain = `gui/${uid}`;
const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

async function main(): Promise<void> {
  const [command, subcommand] = process.argv.slice(2);
  switch (command) {
    case "install": return install();
    case "uninstall": return uninstall(process.argv.includes("--purge"));
    case "start": run("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`]); return;
    case "stop": run("launchctl", ["kill", "SIGTERM", `${domain}/${LABEL}`]); return;
    case "restart": run("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`]); return;
    case "status": run("launchctl", ["print", `${domain}/${LABEL}`]); return;
    case "logs": printLogs(); return;
    case "doctor": console.log(JSON.stringify(await doctor(), null, 2)); return;
    case "token":
      const { stateRoot, hostRoot } = parseDaemonConfig();
      if (subcommand === "revoke") {
        const clientId = process.argv[4];
        if (!clientId) throw new Error("Use token revoke <client-id>.");
        console.log({ clientId, revoked: revokeClientToken({ clientId, stateRoot }) });
        return;
      }
      if (subcommand !== "create" && subcommand !== "rotate") throw new Error("Use token create|rotate <client-id> [token-file] or token revoke <client-id>.");
      const tokenArgs = process.argv.slice(5);
      const tokenFile = tokenArgs[0] && !tokenArgs[0].startsWith("--") ? tokenArgs.shift() : undefined;
      const flags = new Map(tokenArgs.map((value) => {
        const [key, raw = ""] = value.split("=", 2);
        return [key, raw];
      }));
      const capabilityList = flags.get("--capabilities");
      const capabilities = capabilityList === undefined ? undefined : parseCapabilities(capabilityList);
      console.log(generateClientToken({
        clientId: process.argv[4] ?? "host-claude",
        stateRoot,
        ...(tokenFile ? { tokenFile } : {}),
        ...(capabilities ? { capabilities } : {}),
        ...(flags.get("--roots") ? { allowedRoots: flags.get("--roots")!.split(",").filter(Boolean) } : {}),
        ...(flags.get("--max-active") ? { maxActiveJobs: Number(flags.get("--max-active")) } : {}),
        ...(flags.get("--profile") ? { profile: parseProfile(flags.get("--profile")!) } : {}),
        ...(flags.has("--mcp-servers") ? { mcpServers: parseMcpServers(flags.get("--mcp-servers")!) } : {}),
        workspaceRoot: hostRoot
      }));
      return;
    default: throw new Error("Usage: codex-companion install|uninstall|start|stop|restart|status|logs|doctor|token");
  }
}

function install(): void {
  const config = parseDaemonConfig();
  const { projectRoot, stateRoot } = config;
  if (!existsSync(path.join(projectRoot, "dist", "server", "main.js"))) {
    throw new Error("Build missing. Run npm ci && npm run build first.");
  }
  assertCompatibleCodex(config.supportedCodexVersion, config.versionMode);
  mkdirSync(path.join(stateRoot, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(plistPath), { recursive: true });
  const hostToken = path.join(os.homedir(), ".config", "codex-companion", "token");
  ensureClientToken({
    clientId: "host-claude",
    stateRoot,
    tokenFile: hostToken,
    maxActiveJobs: 2,
    capabilities: ["review", "write", "transfer", "host_transfer_path"]
  });
  const ccToken = path.join(stateRoot, "tokens", "cc");
  ensureClientToken({ clientId: "cc", stateRoot, tokenFile: ccToken });
  const nodeDir = path.dirname(process.execPath);
  const proxyEnv = Object.fromEntries(
    PROXY_ENV_NAMES.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))
  );
  const plist = renderLaunchAgent({
    label: LABEL,
    nodeBin: process.execPath,
    projectRoot,
    stateRoot,
    workspaceRoot: config.hostRoot,
    publicRoots: config.publicRoots,
    hostCodexHome: config.hostCodexHome,
    sharedSkillRoots: config.sharedSkillRoots,
    port: config.port,
    resultTtlMs: config.resultTtlMs,
    cancelGraceMs: config.cancelGraceMs,
    statusMaxWaitMs: config.statusMaxWaitMs,
    retentionIntervalMs: config.retentionIntervalMs,
    supportedCodexVersion: config.supportedCodexVersion,
    versionMode: config.versionMode,
    path: `${nodeDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    proxyEnv
  });
  // A proxy URL can carry a user name and password, so a plist that holds one is kept private
  // to its owner.
  const plistMode = Object.keys(proxyEnv).length > 0 ? 0o600 : 0o644;
  writeLaunchAgent(plistPath, plist, plistMode);
  spawnSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
  run("launchctl", ["bootstrap", domain, plistPath]);
  console.log(`Installed ${LABEL}. Use the plugin at ${projectRoot}/claude-plugin.`);
  console.log(`The cc client token is stored at ${ccToken}; copy it to /home/claude/.config/codex-companion/token with mode 0600.`);
}

function assertCompatibleCodex(supportedVersions: string, mode: CompatibilityMode): void {
  const supported = supportedVersions
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const result = spawnSync("codex", ["--version"], { encoding: "utf8", shell: false });
  if (result.error || result.status !== 0) {
    throw result.error ?? new Error(`codex --version exited ${result.status}`);
  }
  const match = `${result.stdout}\n${result.stderr}`.match(/(?:codex-cli\s+)?(\d+\.\d+\.\d+)/);
  const found = match?.[1] ?? "unknown";
  if (!supported.includes(found)) {
    const message = `Codex ${found} is not in the validated set (${supported.join(", ")}).`;
    if (!allowsUnvalidatedVersion(mode, "review")) {
      throw new Error(`${message} Select "review-warn" for native review only, or "warn" to allow all operations.`);
    }
    console.warn(`Warning: ${message} Installing with compatibility mode "${mode}".`);
  }
}

function uninstall(purge: boolean): void {
  spawnSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
  if (existsSync(plistPath)) run("rm", [plistPath]);
  if (purge) {
    throw new Error("Automatic purge is intentionally unsupported; inspect and remove the state directory explicitly.");
  }
  console.log(`Uninstalled ${LABEL}; state retained at ${parseDaemonConfig().stateRoot}.`);
}

function printLogs(): void {
  const { stateRoot } = parseDaemonConfig();
  for (const name of ["daemon.out.log", "daemon.err.log"]) {
    const file = path.join(stateRoot, "logs", name);
    if (existsSync(file)) console.log(`== ${name} ==\n${readFileSync(file, "utf8").slice(-20_000)}`);
  }
}

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { stdio: "inherit", shell: false });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${command} exited ${result.status}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
