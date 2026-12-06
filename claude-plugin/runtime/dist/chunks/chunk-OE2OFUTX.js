import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);
var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/errors.ts
var CompanionError = class extends Error {
  code;
  constructor(code, message, options) {
    super(message, options);
    this.name = "CompanionError";
    this.code = code;
  }
};
function classifyError(error) {
  if (error instanceof CompanionError) return error;
  if (error instanceof Error && "code" in error && isCompanionErrorCode(error.code)) {
    return new CompanionError(error.code, error.message, { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CompanionError("INTERNAL_ERROR", message);
}
function isCompanionErrorCode(value) {
  return typeof value === "string" && [
    "UNAUTHENTICATED",
    "FORBIDDEN",
    "PATH_OUTSIDE_ROOT",
    "SYMLINK_ESCAPE",
    "CAPACITY_EXCEEDED",
    "REPO_BUSY",
    "CODEX_UNAVAILABLE",
    "CODEX_UNAUTHENTICATED",
    "CODEX_INCOMPATIBLE",
    "JOB_NOT_FOUND",
    "JOB_NOT_TERMINAL",
    "TRANSFER_INVALID",
    "CANCEL_TIMEOUT",
    "INTERNAL_ERROR"
  ].includes(value);
}

// src/backend/app-server/app-server-backend.ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path3 from "node:path";
import { pathToFileURL } from "node:url";

// src/backend/app-server/isolated-codex-home.ts
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  symlinkSync
} from "node:fs";
import path from "node:path";
function ensureIsolatedCodexHome(options) {
  const hostCodexHome = path.resolve(options.hostCodexHome);
  const runtimeCodexHome = path.resolve(options.runtimeCodexHome);
  if (hostCodexHome === runtimeCodexHome) {
    throw new Error("The isolated CODEX_HOME must differ from the host CODEX_HOME.");
  }
  const hostAuth = path.join(hostCodexHome, "auth.json");
  const runtimeAuth = path.join(runtimeCodexHome, "auth.json");
  const auth = lstatSync(hostAuth);
  if (!auth.isFile()) {
    throw new Error(`Host Codex authentication is not a regular file: ${hostAuth}`);
  }
  mkdirSync(runtimeCodexHome, { recursive: true, mode: 448 });
  chmodSync(runtimeCodexHome, 448);
  try {
    const current = lstatSync(runtimeAuth);
    if (!current.isSymbolicLink() || readlinkSync(runtimeAuth) !== hostAuth) {
      throw new Error(`Refusing to replace an unexpected isolated auth path: ${runtimeAuth}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    symlinkSync(hostAuth, runtimeAuth);
  }
  return runtimeCodexHome;
}

// src/backend/app-server/shared-skills.ts
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync as lstatSync2, mkdirSync as mkdirSync2, readdirSync, readlinkSync as readlinkSync2, realpathSync, renameSync, statSync, symlinkSync as symlinkSync2, unlinkSync } from "node:fs";
import path2 from "node:path";
function linkSharedSkills(runtimeHome, roots) {
  const directory = path2.join(runtimeHome, ".agents", "skills");
  if (roots.length === 0 && !existsSync(directory)) return;
  mkdirSync2(directory, { recursive: true, mode: 448 });
  const wanted = /* @__PURE__ */ new Map();
  for (const root of roots) {
    for (const [name, target] of skillsIn(root)) {
      if (!wanted.has(name)) wanted.set(name, target);
    }
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || !entry.isSymbolicLink()) continue;
    if (wanted.get(entry.name) === linkTarget(path2.join(directory, entry.name))) {
      wanted.delete(entry.name);
    } else if (!wanted.has(entry.name)) {
      ignoreMissing(() => unlinkSync(path2.join(directory, entry.name)));
    }
  }
  for (const [name, target] of wanted) {
    const link = path2.join(directory, name);
    const current = lstatOrUndefined(link);
    if (current && !current.isSymbolicLink()) continue;
    const staged = path2.join(directory, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}`);
    symlinkSync2(target, staged, "dir");
    try {
      renameSync(staged, link);
    } catch (error) {
      ignoreMissing(() => unlinkSync(staged));
      throw error;
    }
  }
}
function skillsIn(root) {
  let real;
  try {
    real = realpathSync(root);
  } catch {
    return [];
  }
  const skills = [];
  for (const entry of readdirSync(real, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const target = path2.join(real, entry.name);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    try {
      if (!statSync(target).isDirectory() || !statSync(path2.join(target, "SKILL.md")).isFile()) continue;
    } catch {
      continue;
    }
    skills.push([entry.name, target]);
  }
  return skills;
}
function linkTarget(link) {
  try {
    return readlinkSync2(link);
  } catch {
    return void 0;
  }
}
function lstatOrUndefined(file) {
  try {
    return lstatSync2(file);
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    throw error;
  }
}
function ignoreMissing(action) {
  try {
    action();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// src/backend/app-server/app-server-backend.ts
var REQUIRED_METHODS = (() => {
  const review = [
    "initialize",
    "account/read",
    "config/read",
    "thread/start",
    "thread/name/set",
    "review/start",
    "turn/interrupt"
  ];
  return { review, full: [...review, "thread/resume", "turn/start", "externalAgentConfig/import"] };
})();
var AppServerBackend = class {
  #projectRoot;
  #probeCwd;
  #codexBin;
  #env;
  #hostCodexHome;
  #runtimeCodexHome;
  #runtimeHome;
  #sharedSkillRoots;
  #vendorModule;
  #vendorAppServer;
  constructor(options) {
    this.#projectRoot = path3.resolve(options.projectRoot);
    this.#probeCwd = path3.resolve(options.probeCwd);
    this.#codexBin = options.codexBin ?? "codex";
    this.#env = options.env ?? process.env;
    this.#hostCodexHome = path3.resolve(
      options.hostCodexHome ?? this.#env.CODEX_HOME ?? path3.join(os.homedir(), ".codex")
    );
    this.#runtimeCodexHome = path3.resolve(
      options.runtimeCodexHome ?? path3.join(os.homedir(), ".codex-companion", "codex-home")
    );
    this.#runtimeHome = path3.resolve(
      options.runtimeHome ?? path3.join(path3.dirname(this.#runtimeCodexHome), "runtime-home")
    );
    this.#sharedSkillRoots = (options.sharedSkillRoots ?? []).map((root) => path3.resolve(root));
  }
  async probe(options = {}) {
    const version = this.#readCodexVersion();
    if (!version.available) {
      return {
        available: false,
        authenticated: false,
        codexVersion: version.version,
        backend: "app-server",
        detail: version.detail
      };
    }
    try {
      const vendor = await this.#loadVendorModule();
      const env = this.#codexEnv(options.codexHome);
      const auth = await vendor.getCodexAuthStatus(this.#probeCwd, { env });
      return {
        available: auth.available,
        authenticated: auth.loggedIn,
        codexVersion: version.version,
        backend: "app-server",
        detail: auth.detail,
        ...auth.available ? { contract: await this.#checkContract(env, options.codexHome ?? "isolated") } : {}
      };
    } catch (error) {
      return {
        available: false,
        authenticated: false,
        codexVersion: version.version,
        backend: "app-server",
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }
  async review(request) {
    const vendor = await this.#loadVendorModule();
    const result = await callVendor("review", () => vendor.runAppServerReview(request.cwd, {
      target: request.target,
      env: this.#codexEnv(request.codexHome),
      ...request.model ? { model: request.model } : {},
      ...request.signal ? { signal: request.signal } : {},
      ...request.onProgress ? {
        onProgress: (event) => {
          request.onProgress?.(normalizeProgress(event));
        }
      } : {}
    }));
    if (result.status !== 0) {
      throw new CompanionError("CODEX_UNAVAILABLE", `Codex review failed.${result.stderr ? ` ${result.stderr}` : ""}`);
    }
    return {
      status: result.status,
      threadId: result.threadId,
      ...result.sourceThreadId ? { sourceThreadId: result.sourceThreadId } : {},
      ...result.turnId ? { turnId: result.turnId } : {},
      reviewText: result.reviewText ?? "",
      ...result.reasoningSummary ? { reasoningSummary: result.reasoningSummary } : {},
      stderr: result.stderr ?? ""
    };
  }
  async task(request) {
    const vendor = await this.#loadVendorModule();
    const result = await callVendor("task", () => vendor.runAppServerTurn(request.cwd, {
      prompt: request.prompt,
      sandbox: request.readOnly ? "read-only" : "workspace-write",
      persistThread: true,
      env: this.#codexEnv(request.codexHome, request.mcpServers),
      ...request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {},
      ...request.model ? { model: request.model } : {},
      ...request.effort ? { effort: request.effort } : {},
      ...request.signal ? { signal: request.signal } : {},
      ...request.onProgress ? { onProgress: (event) => request.onProgress?.(normalizeProgress(event)) } : {}
    }));
    if (result.status !== 0) {
      throw new CompanionError("CODEX_UNAVAILABLE", `Codex turn failed.${result.stderr ? ` ${result.stderr}` : ""}`);
    }
    return {
      status: result.status,
      threadId: result.threadId,
      ...result.turnId ? { turnId: result.turnId } : {},
      finalMessage: result.finalMessage ?? "",
      ...result.reasoningSummary ? { reasoningSummary: result.reasoningSummary } : {},
      stderr: result.stderr ?? "",
      touchedFiles: result.touchedFiles ?? [],
      commandExecutions: result.commandExecutions ?? []
    };
  }
  async transfer(request) {
    const vendor = await this.#loadVendorModule();
    const result = await callVendor("transfer", () => vendor.importExternalAgentSession(request.cwd, {
      sourcePath: request.sourcePath,
      env: this.#codexEnv(request.codexHome),
      ...request.signal ? { signal: request.signal } : {},
      ...request.onProgress ? { onProgress: (event) => request.onProgress?.(normalizeProgress(event)) } : {}
    }));
    return { threadId: result.threadId, stderr: result.stderr ?? "" };
  }
  /**
   * Whether this Codex offers what the gateway relies on, found out from Codex itself rather than
   * from its version number: the app-server methods the vendored client calls, and, in the
   * isolated home, that no downstream MCP server or plugin is left switched on.
   */
  async #checkContract(env, home) {
    const unchecked = [];
    const offered = this.#offeredMethods(env);
    if (offered.detail) unchecked.push(offered.detail);
    const downstream = home === "isolated" ? await this.#enabledDownstream(env) : {};
    if (downstream.detail) unchecked.push(downstream.detail);
    if (home === "isolated" && downstream.names && downstream.apps === void 0) {
      unchecked.push("Codex did not report its features, so whether it adds the apps of the account could not be checked.");
    }
    return {
      ...offered.methods ? {
        missingMethods: {
          review: REQUIRED_METHODS.review.filter((method) => !offered.methods.has(method)),
          full: REQUIRED_METHODS.full.filter((method) => !offered.methods.has(method))
        }
      } : {},
      ...downstream.names ? { enabledDownstream: downstream.names } : {},
      ...downstream.apps ? { appsSwitchedOn: true } : {},
      ...downstream.defined ? { mcpServers: downstream.defined } : {},
      ...unchecked.length > 0 ? { unchecked } : {}
    };
  }
  /** The app-server methods Codex describes in its protocol schema, without the experimental ones. */
  #offeredMethods(env) {
    const out = mkdtempSync(path3.join(os.tmpdir(), "codex-companion-schema-"));
    try {
      const result = spawnSync(this.#codexBin, ["app-server", "generate-json-schema", "--out", "."], {
        cwd: out,
        env,
        encoding: "utf8",
        stdio: ["ignore", "ignore", "pipe"],
        shell: process.platform === "win32",
        windowsHide: true,
        timeout: 15e3
      });
      if (result.error || result.status !== 0) {
        const reason = result.error?.message ?? (result.stderr.trim() || `exit ${result.status ?? "unknown"}`);
        return { detail: `Codex did not describe its app-server methods: ${reason.slice(0, 200)}` };
      }
      const schema = JSON.parse(readFileSync(path3.join(out, "ClientRequest.json"), "utf8"));
      const methods = new Set(
        (Array.isArray(schema.oneOf) ? schema.oneOf : []).flatMap((variant) => {
          const values = variant?.properties?.method?.enum;
          return Array.isArray(values) ? values.filter((value) => typeof value === "string") : [];
        })
      );
      if (!methods.has("initialize")) return { detail: "Codex described its app-server methods in an unrecognised form." };
      return { methods };
    } catch (error) {
      return { detail: `Codex did not describe its app-server methods: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }
  /**
   * The downstream MCP servers and plugins that a job in the isolated home would still load,
   * read from an App Server started the way a job starts it. The settings a job's App Server is
   * started with are meant to switch them all off; this checks that Codex did so.
   */
  async #enabledDownstream(env) {
    let client;
    try {
      const { CodexAppServerClient } = await this.#loadVendorAppServer();
      client = await CodexAppServerClient.connect(this.#probeCwd, { env, disableBroker: true });
      const response = await client.request("config/read", { includeLayers: false, cwd: null });
      const config = response?.config;
      if (!isRecord(config) || !("mcp_servers" in config)) {
        return { detail: "Codex did not report its MCP servers, so the isolated home could not be checked." };
      }
      return {
        names: [...switchedOn(config.mcp_servers, "MCP server"), ...switchedOn(config.plugins, "plugin")],
        // Signed in, Codex adds an MCP server of its own for the apps of the account, which no
        // mcp_servers entry names. Only the feature switch keeps it out. Codex 0.144.1 and 0.172.0
        // report the switch once it is given; one that reports no features at all says nothing.
        ...isRecord(config.features) ? { apps: config.features.apps !== false } : {},
        defined: isRecord(config.mcp_servers) ? Object.keys(config.mcp_servers) : []
      };
    } catch (error) {
      return {
        detail: `Codex did not report its configuration: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300)
      };
    } finally {
      await client?.close().catch(() => void 0);
    }
  }
  #readCodexVersion() {
    const result = spawnSync(this.#codexBin, ["--version"], {
      cwd: this.#probeCwd,
      env: this.#env,
      encoding: "utf8",
      // Windows finds the `codex.cmd` launcher npm installs only through a shell, which is
      // also how the vendored client starts Codex there. The arguments are fixed.
      shell: process.platform === "win32",
      windowsHide: true
    });
    if (result.error || result.status !== 0) {
      return {
        available: false,
        version: "unknown",
        detail: result.error?.message ?? (result.stderr.trim() || `codex exited with ${result.status ?? "unknown"}`)
      };
    }
    const output = `${result.stdout}
${result.stderr}`.trim();
    const match = output.match(/(?:codex-cli\s+)?(\d+\.\d+\.\d+)/);
    return {
      available: Boolean(match),
      version: match?.[1] ?? "unknown",
      detail: output || "Codex returned no version output"
    };
  }
  #codexEnv(home = "isolated", mcpServers = []) {
    if (home === "host") return { ...this.#env, CODEX_HOME: this.#hostCodexHome };
    const env = this.#isolatedEnv();
    return mcpServers.length > 0 ? { ...env, CODEX_COMPANION_ENABLE_MCP_SERVERS: mcpServers.join(",") } : env;
  }
  #isolatedEnv() {
    const codexHome = ensureIsolatedCodexHome({
      hostCodexHome: this.#hostCodexHome,
      runtimeCodexHome: this.#runtimeCodexHome
    });
    try {
      linkSharedSkills(this.#runtimeHome, this.#sharedSkillRoots);
    } catch (error) {
      console.error(`Shared skills were not linked: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      ...this.#env,
      HOME: this.#runtimeHome,
      CODEX_HOME: codexHome,
      CODEX_COMPANION_DISABLE_DOWNSTREAM_MCP: "1"
    };
  }
  #loadVendorModule() {
    this.#vendorModule ??= import(pathToFileURL(
      path3.join(
        this.#projectRoot,
        "vendor/openai-codex-plugin-cc/plugins/codex/scripts/lib/codex.mjs"
      )
    ).href);
    return this.#vendorModule;
  }
  #loadVendorAppServer() {
    this.#vendorAppServer ??= import(pathToFileURL(
      path3.join(
        this.#projectRoot,
        "vendor/openai-codex-plugin-cc/plugins/codex/scripts/lib/app-server.mjs"
      )
    ).href);
    return this.#vendorAppServer;
  }
};
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function switchedOn(table, kind) {
  if (!isRecord(table)) return [];
  return Object.entries(table).filter(([, settings]) => !(isRecord(settings) && settings.enabled === false)).map(([name]) => `${kind} ${name}`);
}
function normalizeProgress(event) {
  if (typeof event === "string") {
    return { message: event, phase: "running" };
  }
  return {
    message: event.message,
    phase: event.phase ?? "running",
    ...event.threadId ? { threadId: event.threadId } : {},
    ...event.turnId ? { turnId: event.turnId } : {},
    ...event.logBody ? { fullText: event.logBody } : {}
  };
}
async function callVendor(kind, call) {
  try {
    return await call();
  } catch (error) {
    if (error instanceof CompanionError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const rpcCode = error?.rpcCode;
    if (rpcCode === -32601 || /does not support .*transfer|unsupported.*Codex|update Codex/i.test(message)) {
      throw new CompanionError("CODEX_INCOMPATIBLE", message, { cause: error });
    }
    if (/authentication expired|not authenticated|run (?:codex )?login|login required/i.test(message)) {
      throw new CompanionError("CODEX_UNAUTHENTICATED", message, { cause: error });
    }
    const nodeCode = error?.code;
    if (kind === "transfer" && ["ENOENT", "EACCES", "EPERM", "EISDIR"].includes(nodeCode ?? "")) {
      throw new CompanionError("TRANSFER_INVALID", message, { cause: error });
    }
    throw new CompanionError("CODEX_UNAVAILABLE", message, { cause: error });
  }
}

// src/platform/process-tree.ts
import { execFileSync, spawnSync as spawnSync2 } from "node:child_process";
import path4 from "node:path";
var system32 = () => path4.join(process.env.SystemRoot || "C:\\Windows", "System32");
function stopProcessTree(pid, force) {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  }
  const result = spawnSync2(path4.join(system32(), "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 1e4
  });
  if (result.error) throw result.error;
  if (result.status === 128) return false;
  if (result.status !== 0) throw new Error(`taskkill exited ${result.status} for process ${pid}.`);
  return true;
}
function processCommandLine(pid) {
  try {
    if (process.platform !== "win32") {
      return execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
        encoding: "utf8",
        timeout: 2e3
      }).trim();
    }
    return execFileSync(
      path4.join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}').CommandLine`],
      { encoding: "utf8", timeout: 15e3, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
  } catch {
    return "";
  }
}

export {
  __export,
  CompanionError,
  classifyError,
  isCompanionErrorCode,
  AppServerBackend,
  stopProcessTree,
  processCommandLine
};
