import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);
import {
  JobStore,
  PROXY_ENV_NAMES,
  ReadinessGate,
  hashToken,
  parseCapabilities,
  parseDaemonConfig,
  parseProfile
} from "../chunks/chunk-MI5CEXV4.js";
import {
  AppServerBackend
} from "../chunks/chunk-FKBSBFF5.js";

// src/cli/main.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2 } from "node:fs";
import { spawnSync } from "node:child_process";
import os2 from "node:os";
import path3 from "node:path";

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
    <key>CODEX_HOME</key><string>${xml(options.hostCodexHome)}</string>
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
    runtimeHome: path.join(stateRoot, "runtime-home")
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

// src/server/client-tokens.ts
import { randomBytes as randomBytes2 } from "node:crypto";
import { chmodSync as chmodSync2, mkdirSync, readFileSync, realpathSync, renameSync as renameSync2, rmSync as rmSync2, writeFileSync as writeFileSync2 } from "node:fs";
import os from "node:os";
import path2 from "node:path";
function generateClientToken(options) {
  const resolved = resolveClientTokenOptions(options);
  const { clientId, stateRoot, tokenFile, capabilities, allowedRoots, maxActiveJobs, profile } = resolved;
  prepareTokenDirectories(resolved);
  const token = randomBytes2(32).toString("base64url");
  const stagedTokenFile = stageTokenWrite(tokenFile, `${token}
`);
  let store;
  let previous;
  let tokenFileCommitted = false;
  try {
    store = new JobStore(path2.join(stateRoot, "jobs.sqlite3"));
    previous = store.listClients().find((record) => record.clientId === clientId);
    previous = reconcilePendingRotation(store, previous, tokenFile);
    requireSameProfile(previous, profile);
    const next = {
      clientId,
      tokenHash: hashToken(token),
      enabled: true,
      capabilities,
      allowedRoots,
      maxActiveJobs,
      profile
    };
    store.upsertClient(previous ? { ...next, tokenHash: previous.tokenHash, pendingTokenHash: next.tokenHash } : next);
    commitStagedToken(stagedTokenFile, tokenFile);
    tokenFileCommitted = true;
    store.upsertClient(next);
    return { clientId, tokenFile };
  } catch (error) {
    if (store && !tokenFileCommitted) {
      try {
        if (previous) store.upsertClient(previous);
        else store.deleteClient(clientId);
      } catch {
      }
    }
    throw error;
  } finally {
    store?.close();
    rmSync2(stagedTokenFile, { force: true });
  }
}
function ensureClientToken(options) {
  const resolved = resolveClientTokenOptions(options);
  prepareTokenDirectories(resolved);
  const store = new JobStore(path2.join(resolved.stateRoot, "jobs.sqlite3"));
  let usable = false;
  try {
    let record = store.listClients().find((candidate) => candidate.clientId === resolved.clientId);
    record = reconcilePendingRotation(store, record, resolved.tokenFile);
    const fileHash = readTokenHash(resolved.tokenFile);
    requireSameProfile(record, resolved.profile);
    usable = Boolean(record?.enabled && fileHash && record.tokenHash === fileHash);
    if (usable && record) {
      const desired = {
        ...record,
        capabilities: resolved.capabilities,
        allowedRoots: resolved.allowedRoots,
        maxActiveJobs: resolved.maxActiveJobs,
        profile: resolved.profile,
        enabled: true
      };
      if (!samePolicy(record, desired)) store.upsertClient(desired);
    }
  } finally {
    store.close();
  }
  if (usable) return { clientId: resolved.clientId, tokenFile: resolved.tokenFile, rotated: false };
  return { ...generateClientToken(resolved), rotated: true };
}
function resolveClientTokenOptions(options) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.clientId)) throw new Error("Invalid client id.");
  const stateRoot = path2.resolve(options.stateRoot ?? path2.join(os.homedir(), ".codex-companion"));
  const tokenFile = path2.resolve(
    options.tokenFile ?? path2.join(os.homedir(), ".config", "codex-companion", "token")
  );
  const capabilities = options.capabilities ?? ["review", "write", "transfer"];
  const profile = options.profile ?? "sandboxed";
  const allowedRoots = [...new Set(options.allowedRoots ?? (profile === "local" ? [] : ["/workspace"]))];
  const maxActiveJobs = options.maxActiveJobs ?? 1;
  if (profile !== "local" && allowedRoots.length === 0) throw new Error("At least one allowed root is required.");
  if (profile === "local" && options.workspaceRoot && isInside(options.workspaceRoot, tokenFile)) {
    throw new Error("The token of a local client must be kept outside the shared workspace.");
  }
  if (allowedRoots.some((root) => !path2.isAbsolute(root))) {
    throw new Error("Allowed roots must be absolute paths.");
  }
  if (!Number.isInteger(maxActiveJobs) || maxActiveJobs < 1 || maxActiveJobs > 2) {
    throw new Error("maxActiveJobs must be 1 or 2.");
  }
  return { clientId: options.clientId, stateRoot, tokenFile, capabilities, allowedRoots, maxActiveJobs, profile };
}
function requireSameProfile(record, profile) {
  const current = record?.profile ?? "sandboxed";
  if (record && current !== profile) {
    throw new Error(
      `Client ${record.clientId} has profile ${current}; a client's profile cannot change. Pass --profile=${current}, or create a client with a new id${record.enabled ? " and revoke this one" : ""}.`
    );
  }
}
function isInside(directory, file) {
  const real = (target) => {
    try {
      return realpathSync.native(target);
    } catch {
      const parent = path2.dirname(target);
      return parent === target ? target : path2.join(real(parent), path2.basename(target));
    }
  };
  const relative = path2.relative(real(path2.resolve(directory)), real(path2.resolve(file)));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path2.sep}`) && !path2.isAbsolute(relative);
}
function prepareTokenDirectories(options) {
  mkdirSync(options.stateRoot, { recursive: true, mode: 448 });
  mkdirSync(path2.dirname(options.tokenFile), { recursive: true, mode: 448 });
}
function revokeClientToken(options) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.clientId)) throw new Error("Invalid client id.");
  const stateRoot = path2.resolve(options.stateRoot ?? path2.join(os.homedir(), ".codex-companion"));
  const store = new JobStore(path2.join(stateRoot, "jobs.sqlite3"));
  try {
    return store.revokeClient(options.clientId);
  } finally {
    store.close();
  }
}
function stageTokenWrite(file, content) {
  const temporary = `${file}.${process.pid}.${randomBytes2(6).toString("hex")}.tmp`;
  writeFileSync2(temporary, content, { mode: 384 });
  chmodSync2(temporary, 384);
  return temporary;
}
function commitStagedToken(temporary, file) {
  renameSync2(temporary, file);
}
function reconcilePendingRotation(store, record, tokenFile) {
  if (!record?.pendingTokenHash) return record;
  let fileHash;
  try {
    fileHash = hashToken(readFileSync(tokenFile, "utf8").trim());
  } catch {
  }
  const { pendingTokenHash, ...stableRecord } = record;
  const reconciled = {
    ...stableRecord,
    tokenHash: fileHash === pendingTokenHash ? pendingTokenHash : record.tokenHash
  };
  store.upsertClient(reconciled);
  return reconciled;
}
function readTokenHash(tokenFile) {
  try {
    const token = readFileSync(tokenFile, "utf8").trim();
    return token ? hashToken(token) : void 0;
  } catch {
    return void 0;
  }
}
function samePolicy(left, right) {
  return left.enabled === right.enabled && left.maxActiveJobs === right.maxActiveJobs && JSON.stringify(left.capabilities ?? []) === JSON.stringify(right.capabilities ?? []) && JSON.stringify(left.allowedRoots ?? []) === JSON.stringify(right.allowedRoots ?? []);
}

// src/cli/main.ts
var LABEL = "com.local.codex-companion-mcp";
var uid = process.getuid?.() ?? 0;
var domain = `gui/${uid}`;
var plistPath = path3.join(os2.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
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
  if (!existsSync2(path3.join(projectRoot, "dist", "server", "main.js"))) {
    throw new Error("Build missing. Run npm ci && npm run build first.");
  }
  assertCompatibleCodex(config.supportedCodexVersion, config.versionMode);
  mkdirSync2(path3.join(stateRoot, "logs"), { recursive: true, mode: 448 });
  mkdirSync2(path3.dirname(plistPath), { recursive: true });
  const hostToken = path3.join(os2.homedir(), ".config", "codex-companion", "token");
  ensureClientToken({
    clientId: "host-claude",
    stateRoot,
    tokenFile: hostToken,
    maxActiveJobs: 2,
    capabilities: ["review", "write", "transfer", "host_transfer_path"]
  });
  const ccToken = path3.join(stateRoot, "tokens", "cc");
  ensureClientToken({ clientId: "cc", stateRoot, tokenFile: ccToken });
  const nodeDir = path3.dirname(process.execPath);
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
    if (mode === "warn") console.warn(`Warning: ${message} Installing anyway because compatibility mode is "warn".`);
    else throw new Error(`${message} Set CODEX_COMPANION_CODEX_VERSION_MODE=warn to install anyway after validating manually.`);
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
    const file = path3.join(stateRoot, "logs", name);
    if (existsSync2(file)) console.log(`== ${name} ==
${readFileSync2(file, "utf8").slice(-2e4)}`);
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
