import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);
import {
  JobStore,
  PROXY_ENV_NAMES,
  ReadinessGate,
  allowsUnvalidatedVersion,
  ensureClientToken,
  generateClientToken,
  parseCapabilities,
  parseDaemonConfig,
  parseMcpServers,
  parseProfile,
  revokeClientToken
} from "../chunks/chunk-2JTV5NKE.js";
import {
  AppServerBackend
} from "../chunks/chunk-OE2OFUTX.js";

// src/cli/main.ts
import { existsSync as existsSync2, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path2 from "node:path";

// src/deploy/launch-agent.ts
import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
function renderLaunchAgent(options) {
  const resultTtlDays = options.resultTtlMs / (24 * 60 * 60 * 1e3);
  const server = `${options.projectRoot}/dist/server/main.js`;
  const out = `${options.stateRoot}/logs/daemon.out.log`;
  const error = `${options.stateRoot}/logs/daemon.err.log`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(options.label)}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(options.nodeBin)}</string><string>${xml(server)}</string></array>
  <key>WorkingDirectory</key><string>${xml(options.projectRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(options.path)}</string>
    <key>CODEX_COMPANION_PROJECT_ROOT</key><string>${xml(options.projectRoot)}</string>
    <key>CODEX_COMPANION_STATE_ROOT</key><string>${xml(options.stateRoot)}</string>
    <key>CODEX_COMPANION_WORKSPACE</key><string>${xml(options.workspaceRoot)}</string>
    <key>CODEX_COMPANION_PUBLIC_ROOTS</key><string>${xml(options.publicRoots.join(","))}</string>
    <key>CODEX_HOME</key><string>${xml(options.hostCodexHome)}</string>${options.sharedSkillRoots?.length ? `
    <key>CODEX_COMPANION_SHARED_SKILLS</key><string>${xml(options.sharedSkillRoots.join(","))}</string>` : ""}
    <key>CODEX_COMPANION_PORT</key><string>${options.port}</string>
    <key>CODEX_COMPANION_HOST</key><string>127.0.0.1</string>
    <key>CODEX_COMPANION_RESULT_TTL_DAYS</key><string>${resultTtlDays}</string>
    <key>CODEX_COMPANION_CANCEL_GRACE_MS</key><string>${options.cancelGraceMs}</string>
    <key>CODEX_COMPANION_STATUS_MAX_WAIT_MS</key><string>${options.statusMaxWaitMs}</string>
    <key>CODEX_COMPANION_RETENTION_INTERVAL_MS</key><string>${options.retentionIntervalMs}</string>
    <key>CODEX_COMPANION_SUPPORTED_CODEX_VERSION</key><string>${xml(options.supportedCodexVersion)}</string>
    <key>CODEX_COMPANION_CODEX_VERSION_MODE</key><string>${options.versionMode}</string>${Object.entries(options.proxyEnv).map(([name, value]) => `
    <key>${xml(name)}</key><string>${xml(value)}</string>`).join("")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(out)}</string>
  <key>StandardErrorPath</key><string>${xml(error)}</string>
</dict>
</plist>
`;
}
function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function writeLaunchAgent(file, content, mode) {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, { mode, flag: "wx" });
    chmodSync(temporary, mode);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

// src/server/doctor-report.ts
import { existsSync } from "node:fs";
import path from "node:path";
async function doctor(env = process.env, dependencies = {}) {
  const config = parseDaemonConfig(env);
  const { projectRoot, stateRoot, hostRoot: workspace } = config;
  const backend = dependencies.backend ?? new AppServerBackend({
    projectRoot,
    probeCwd: workspace,
    env,
    hostCodexHome: config.hostCodexHome,
    runtimeCodexHome: path.join(stateRoot, "codex-home"),
    runtimeHome: path.join(stateRoot, "runtime-home"),
    sharedSkillRoots: config.sharedSkillRoots
  });
  const probe = await new ReadinessGate(
    backend,
    config.supportedCodexVersion,
    { mode: config.versionMode }
  ).probe();
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  let clients;
  try {
    clients = store.listClients().filter((client) => client.enabled).length;
  } finally {
    store.close();
  }
  const buildPresent = dependencies.buildPresent ?? existsSync(path.join(projectRoot, "dist/server/main.js"));
  return {
    ready: probe.ready && clients > 0 && buildPresent,
    backend: probe,
    clients,
    projectRoot,
    stateRoot,
    workspace,
    buildPresent
  };
}

// src/cli/main.ts
var LABEL = "com.local.codex-companion-mcp";
var uid = process.getuid?.() ?? 0;
var domain = `gui/${uid}`;
var plistPath = path2.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
async function main() {
  const [command, subcommand] = process.argv.slice(2);
  switch (command) {
    case "install":
      return install();
    case "uninstall":
      return uninstall(process.argv.includes("--purge"));
    case "start":
      run("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`]);
      return;
    case "stop":
      run("launchctl", ["kill", "SIGTERM", `${domain}/${LABEL}`]);
      return;
    case "restart":
      run("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`]);
      return;
    case "status":
      run("launchctl", ["print", `${domain}/${LABEL}`]);
      return;
    case "logs":
      printLogs();
      return;
    case "doctor":
      console.log(JSON.stringify(await doctor(), null, 2));
      return;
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
      const tokenFile = tokenArgs[0] && !tokenArgs[0].startsWith("--") ? tokenArgs.shift() : void 0;
      const flags = new Map(tokenArgs.map((value) => {
        const [key, raw = ""] = value.split("=", 2);
        return [key, raw];
      }));
      const capabilityList = flags.get("--capabilities");
      const capabilities = capabilityList === void 0 ? void 0 : parseCapabilities(capabilityList);
      console.log(generateClientToken({
        clientId: process.argv[4] ?? "host-claude",
        stateRoot,
        ...tokenFile ? { tokenFile } : {},
        ...capabilities ? { capabilities } : {},
        ...flags.get("--roots") ? { allowedRoots: flags.get("--roots").split(",").filter(Boolean) } : {},
        ...flags.get("--max-active") ? { maxActiveJobs: Number(flags.get("--max-active")) } : {},
        ...flags.get("--profile") ? { profile: parseProfile(flags.get("--profile")) } : {},
        ...flags.has("--mcp-servers") ? { mcpServers: parseMcpServers(flags.get("--mcp-servers")) } : {},
        workspaceRoot: hostRoot
      }));
      return;
    default:
      throw new Error("Usage: codex-companion install|uninstall|start|stop|restart|status|logs|doctor|token");
  }
}
function install() {
  const config = parseDaemonConfig();
  const { projectRoot, stateRoot } = config;
  if (!existsSync2(path2.join(projectRoot, "dist", "server", "main.js"))) {
    throw new Error("Build missing. Run npm ci && npm run build first.");
  }
  assertCompatibleCodex(config.supportedCodexVersion, config.versionMode);
  mkdirSync(path2.join(stateRoot, "logs"), { recursive: true, mode: 448 });
  mkdirSync(path2.dirname(plistPath), { recursive: true });
  const hostToken = path2.join(os.homedir(), ".config", "codex-companion", "token");
  ensureClientToken({
    clientId: "host-claude",
    stateRoot,
    tokenFile: hostToken,
    maxActiveJobs: 2,
    capabilities: ["review", "write", "transfer", "host_transfer_path"]
  });
  const ccToken = path2.join(stateRoot, "tokens", "cc");
  ensureClientToken({ clientId: "cc", stateRoot, tokenFile: ccToken });
  const nodeDir = path2.dirname(process.execPath);
  const proxyEnv = Object.fromEntries(
    PROXY_ENV_NAMES.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : [])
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
  const plistMode = Object.keys(proxyEnv).length > 0 ? 384 : 420;
  writeLaunchAgent(plistPath, plist, plistMode);
  spawnSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
  run("launchctl", ["bootstrap", domain, plistPath]);
  console.log(`Installed ${LABEL}. Use the plugin at ${projectRoot}/claude-plugin.`);
  console.log(`The cc client token is stored at ${ccToken}; copy it to /home/claude/.config/codex-companion/token with mode 0600.`);
}
function assertCompatibleCodex(supportedVersions, mode) {
  const supported = supportedVersions.split(",").map((value) => value.trim()).filter(Boolean);
  const result = spawnSync("codex", ["--version"], { encoding: "utf8", shell: false });
  if (result.error || result.status !== 0) {
    throw result.error ?? new Error(`codex --version exited ${result.status}`);
  }
  const match = `${result.stdout}
${result.stderr}`.match(/(?:codex-cli\s+)?(\d+\.\d+\.\d+)/);
  const found = match?.[1] ?? "unknown";
  if (!supported.includes(found)) {
    const message = `Codex ${found} is not in the validated set (${supported.join(", ")}).`;
    if (!allowsUnvalidatedVersion(mode, "review")) {
      throw new Error(`${message} Select "review-warn" for native review only, or "warn" to allow all operations.`);
    }
    console.warn(`Warning: ${message} Installing with compatibility mode "${mode}".`);
  }
}
function uninstall(purge) {
  spawnSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
  if (existsSync2(plistPath)) run("rm", [plistPath]);
  if (purge) {
    throw new Error("Automatic purge is intentionally unsupported; inspect and remove the state directory explicitly.");
  }
  console.log(`Uninstalled ${LABEL}; state retained at ${parseDaemonConfig().stateRoot}.`);
}
function printLogs() {
  const { stateRoot } = parseDaemonConfig();
  for (const name of ["daemon.out.log", "daemon.err.log"]) {
    const file = path2.join(stateRoot, "logs", name);
    if (existsSync2(file)) console.log(`== ${name} ==
${readFileSync(file, "utf8").slice(-2e4)}`);
  }
}
function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", shell: false });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${command} exited ${result.status}`);
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
