import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type {
  BackendContract,
  BackendProbe,
  BackendProgress,
  BackendReviewRequest,
  BackendReviewResult,
  BackendTaskRequest,
  BackendTaskResult,
  BackendTransferRequest,
  BackendTransferResult,
  CodexHome,
  CodexBackend,
  CodexOperation
} from "../codex-backend.js";
import { ensureIsolatedCodexHome } from "./isolated-codex-home.js";
import { linkSharedSkills } from "./shared-skills.js";
import { CompanionError } from "../../errors.js";

type VendorAuthStatus = {
  available: boolean;
  loggedIn: boolean;
  detail: string;
};

type VendorCodexModule = {
  getCodexAuthStatus(cwd: string, options?: { env?: NodeJS.ProcessEnv }): Promise<VendorAuthStatus>;
  runAppServerReview(
    cwd: string,
    options: {
      target: BackendReviewRequest["target"];
      model?: string;
      env?: NodeJS.ProcessEnv;
      onProgress?: (event: string | VendorProgressEvent) => void;
      signal?: AbortSignal;
    }
  ): Promise<VendorReviewResult>;
  runAppServerTurn(
    cwd: string,
    options: {
      prompt: string;
      sandbox: "read-only" | "workspace-write";
      persistThread: boolean;
      resumeThreadId?: string;
      model?: string;
      effort?: string;
      env?: NodeJS.ProcessEnv;
      onProgress?: (event: string | VendorProgressEvent) => void;
      signal?: AbortSignal;
    }
  ): Promise<VendorTaskResult>;
  importExternalAgentSession(
    cwd: string,
    options: {
      sourcePath: string;
      env?: NodeJS.ProcessEnv;
      onProgress?: (event: string | VendorProgressEvent) => void;
      signal?: AbortSignal;
    }
  ): Promise<{ threadId: string; stderr?: string | null }>;
};

type VendorAppServerModule = {
  CodexAppServerClient: {
    connect(
      cwd: string,
      options: { env?: NodeJS.ProcessEnv; disableBroker?: boolean }
    ): Promise<{ request(method: string, params: unknown): Promise<unknown>; close(): Promise<void> }>;
  };
};

// The app-server methods each kind of operation calls through the vendored client: the probe
// itself reads the account and the configuration; a review starts and names a thread, reviews,
// and may interrupt the turn; a task or transfer also resumes threads, runs turns and imports
// sessions. `thread/list` is left out: the client goes on without it.
const REQUIRED_METHODS: Record<CodexOperation, readonly string[]> = (() => {
  const review = [
    "initialize", "account/read", "config/read", "thread/start", "thread/name/set", "review/start", "turn/interrupt"
  ];
  return { review, full: [...review, "thread/resume", "turn/start", "externalAgentConfig/import"] };
})();

type VendorProgressEvent = {
  message: string;
  phase?: string | null;
  threadId?: string;
  turnId?: string;
  logBody?: string | null;
};

type VendorReviewResult = {
  status: number;
  threadId: string;
  sourceThreadId?: string;
  turnId?: string;
  reviewText?: string | null;
  reasoningSummary?: string | null;
  stderr?: string | null;
};

type VendorTaskResult = {
  status: number;
  threadId: string;
  turnId?: string;
  finalMessage?: string | null;
  reasoningSummary?: string | null;
  stderr?: string | null;
  touchedFiles?: string[];
  commandExecutions?: unknown[];
};

export type AppServerBackendOptions = {
  projectRoot: string;
  probeCwd: string;
  codexBin?: string;
  env?: NodeJS.ProcessEnv;
  hostCodexHome?: string;
  runtimeCodexHome?: string;
  runtimeHome?: string;
  // Directories of host skills that the isolated Codex loads as its user's own.
  sharedSkillRoots?: string[];
};

export class AppServerBackend implements CodexBackend {
  readonly #projectRoot: string;
  readonly #probeCwd: string;
  readonly #codexBin: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #hostCodexHome: string;
  readonly #runtimeCodexHome: string;
  readonly #runtimeHome: string;
  readonly #sharedSkillRoots: string[];
  #vendorModule?: Promise<VendorCodexModule>;
  #vendorAppServer?: Promise<VendorAppServerModule>;

  constructor(options: AppServerBackendOptions) {
    this.#projectRoot = path.resolve(options.projectRoot);
    this.#probeCwd = path.resolve(options.probeCwd);
    this.#codexBin = options.codexBin ?? "codex";
    this.#env = options.env ?? process.env;
    this.#hostCodexHome = path.resolve(
      options.hostCodexHome ?? this.#env.CODEX_HOME ?? path.join(os.homedir(), ".codex")
    );
    this.#runtimeCodexHome = path.resolve(
      options.runtimeCodexHome ?? path.join(os.homedir(), ".codex-companion", "codex-home")
    );
    this.#runtimeHome = path.resolve(
      options.runtimeHome ?? path.join(path.dirname(this.#runtimeCodexHome), "runtime-home")
    );
    this.#sharedSkillRoots = (options.sharedSkillRoots ?? []).map((root) => path.resolve(root));
  }

  async probe(options: { codexHome?: CodexHome } = {}): Promise<BackendProbe> {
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
        ...(auth.available ? { contract: await this.#checkContract(env, options.codexHome ?? "isolated") } : {})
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

  async review(request: BackendReviewRequest): Promise<BackendReviewResult> {
    const vendor = await this.#loadVendorModule();
    const result = await callVendor("review", () => vendor.runAppServerReview(request.cwd, {
      target: request.target,
      env: this.#codexEnv(request.codexHome),
      ...(request.model ? { model: request.model } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.onProgress
        ? {
            onProgress: (event: string | VendorProgressEvent) => {
              request.onProgress?.(normalizeProgress(event));
            }
          }
        : {})
    }));
    if (result.status !== 0) {
      throw new CompanionError("CODEX_UNAVAILABLE", `Codex review failed.${result.stderr ? ` ${result.stderr}` : ""}`);
    }

    return {
      status: result.status,
      threadId: result.threadId,
      ...(result.sourceThreadId ? { sourceThreadId: result.sourceThreadId } : {}),
      ...(result.turnId ? { turnId: result.turnId } : {}),
      reviewText: result.reviewText ?? "",
      ...(result.reasoningSummary ? { reasoningSummary: result.reasoningSummary } : {}),
      stderr: result.stderr ?? ""
    };
  }

  async task(request: BackendTaskRequest): Promise<BackendTaskResult> {
    const vendor = await this.#loadVendorModule();
    const result = await callVendor("task", () => vendor.runAppServerTurn(request.cwd, {
      prompt: request.prompt,
      sandbox: request.readOnly ? "read-only" : "workspace-write",
      persistThread: true,
      env: this.#codexEnv(request.codexHome, request.mcpServers),
      ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.onProgress
        ? { onProgress: (event: string | VendorProgressEvent) => request.onProgress?.(normalizeProgress(event)) }
        : {})
    }));
    if (result.status !== 0) {
      throw new CompanionError("CODEX_UNAVAILABLE", `Codex turn failed.${result.stderr ? ` ${result.stderr}` : ""}`);
    }
    return {
      status: result.status,
      threadId: result.threadId,
      ...(result.turnId ? { turnId: result.turnId } : {}),
      finalMessage: result.finalMessage ?? "",
      ...(result.reasoningSummary ? { reasoningSummary: result.reasoningSummary } : {}),
      stderr: result.stderr ?? "",
      touchedFiles: result.touchedFiles ?? [],
      commandExecutions: result.commandExecutions ?? []
    };
  }

  async transfer(request: BackendTransferRequest): Promise<BackendTransferResult> {
    const vendor = await this.#loadVendorModule();
    const result = await callVendor("transfer", () => vendor.importExternalAgentSession(request.cwd, {
      sourcePath: request.sourcePath,
      env: this.#codexEnv(request.codexHome),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.onProgress
        ? { onProgress: (event: string | VendorProgressEvent) => request.onProgress?.(normalizeProgress(event)) }
        : {})
    }));
    return { threadId: result.threadId, stderr: result.stderr ?? "" };
  }

  /**
   * Whether this Codex offers what the gateway relies on, found out from Codex itself rather than
   * from its version number: the app-server methods the vendored client calls, and, in the
   * isolated home, that no downstream MCP server or plugin is left switched on.
   */
  async #checkContract(env: NodeJS.ProcessEnv, home: CodexHome): Promise<BackendContract> {
    const unchecked: string[] = [];
    const offered = this.#offeredMethods(env);
    if (offered.detail) unchecked.push(offered.detail);
    const downstream = home === "isolated" ? await this.#enabledDownstream(env) : {};
    if (downstream.detail) unchecked.push(downstream.detail);
    if (home === "isolated" && downstream.names && downstream.apps === undefined) {
      unchecked.push("Codex did not report its features, so whether it adds the apps of the account could not be checked.");
    }
    return {
      ...(offered.methods
        ? {
            missingMethods: {
              review: REQUIRED_METHODS.review.filter((method) => !offered.methods.has(method)),
              full: REQUIRED_METHODS.full.filter((method) => !offered.methods.has(method))
            }
          }
        : {}),
      ...(downstream.names ? { enabledDownstream: downstream.names } : {}),
      ...(downstream.apps ? { appsSwitchedOn: true as const } : {}),
      ...(downstream.defined ? { mcpServers: downstream.defined } : {}),
      ...(unchecked.length > 0 ? { unchecked } : {})
    };
  }

  /** The app-server methods Codex describes in its protocol schema, without the experimental ones. */
  #offeredMethods(env: NodeJS.ProcessEnv): { methods: Set<string>; detail?: undefined } | { methods?: undefined; detail: string } {
    const out = mkdtempSync(path.join(os.tmpdir(), "codex-companion-schema-"));
    try {
      // Written into the working directory, so that no path needs quoting through the shell
      // Windows starts Codex with.
      const result = spawnSync(this.#codexBin, ["app-server", "generate-json-schema", "--out", "."], {
        cwd: out,
        env,
        encoding: "utf8",
        stdio: ["ignore", "ignore", "pipe"],
        shell: process.platform === "win32",
        windowsHide: true,
        timeout: 15_000
      });
      if (result.error || result.status !== 0) {
        const reason = result.error?.message ?? (result.stderr.trim() || `exit ${result.status ?? "unknown"}`);
        return { detail: `Codex did not describe its app-server methods: ${reason.slice(0, 200)}` };
      }
      const schema = JSON.parse(readFileSync(path.join(out, "ClientRequest.json"), "utf8")) as { oneOf?: unknown };
      const methods = new Set(
        (Array.isArray(schema.oneOf) ? schema.oneOf : []).flatMap((variant) => {
          const values = (variant as { properties?: { method?: { enum?: unknown } } } | null)?.properties?.method?.enum;
          return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
        })
      );
      // A schema that does not even name the first request is one this reading does not understand.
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
  async #enabledDownstream(
    env: NodeJS.ProcessEnv
  ): Promise<{ names?: string[]; defined?: string[]; apps?: boolean; detail?: string }> {
    let client: Awaited<ReturnType<VendorAppServerModule["CodexAppServerClient"]["connect"]>> | undefined;
    try {
      const { CodexAppServerClient } = await this.#loadVendorAppServer();
      client = await CodexAppServerClient.connect(this.#probeCwd, { env, disableBroker: true });
      // No working directory: the home's own settings, without those of any project.
      const response = await client.request("config/read", { includeLayers: false, cwd: null });
      const config = (response as { config?: unknown } | null)?.config;
      if (!isRecord(config) || !("mcp_servers" in config)) {
        return { detail: "Codex did not report its MCP servers, so the isolated home could not be checked." };
      }
      return {
        names: [...switchedOn(config.mcp_servers, "MCP server"), ...switchedOn(config.plugins, "plugin")],
        // Signed in, Codex adds an MCP server of its own for the apps of the account, which no
        // mcp_servers entry names. Only the feature switch keeps it out. Codex 0.144.1 and 0.172.0
        // report the switch once it is given; one that reports no features at all says nothing.
        ...(isRecord(config.features) ? { apps: config.features.apps !== false } : {}),
        defined: isRecord(config.mcp_servers) ? Object.keys(config.mcp_servers) : []
      };
    } catch (error) {
      return {
        detail: `Codex did not report its configuration: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300)
      };
    } finally {
      await client?.close().catch(() => undefined);
    }
  }

  #readCodexVersion(): { available: boolean; version: string; detail: string } {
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
        detail:
          result.error?.message ??
          (result.stderr.trim() || `codex exited with ${result.status ?? "unknown"}`)
      };
    }

    const output = `${result.stdout}\n${result.stderr}`.trim();
    const match = output.match(/(?:codex-cli\s+)?(\d+\.\d+\.\d+)/);
    return {
      available: Boolean(match),
      version: match?.[1] ?? "unknown",
      detail: output || "Codex returned no version output"
    };
  }

  #codexEnv(home: CodexHome = "isolated", mcpServers: readonly string[] = []): NodeJS.ProcessEnv {
    // The host's own Codex, as the host user would run it. The home is named outright so that
    // the run does not depend on what the daemon happened to inherit.
    if (home === "host") return { ...this.#env, CODEX_HOME: this.#hostCodexHome };
    const env = this.#isolatedEnv();
    // The vendored client turns these into `-c mcp_servers.<name>.enabled=true`, after the
    // settings that switch every downstream server off.
    return mcpServers.length > 0 ? { ...env, CODEX_COMPANION_ENABLE_MCP_SERVERS: mcpServers.join(",") } : env;
  }

  #isolatedEnv(): NodeJS.ProcessEnv {
    const codexHome = ensureIsolatedCodexHome({
      hostCodexHome: this.#hostCodexHome,
      runtimeCodexHome: this.#runtimeCodexHome
    });
    try {
      linkSharedSkills(this.#runtimeHome, this.#sharedSkillRoots);
    } catch (error) {
      // Shared skills are a convenience: a job runs without them rather than not at all.
      console.error(`Shared skills were not linked: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      ...this.#env,
      HOME: this.#runtimeHome,
      CODEX_HOME: codexHome,
      CODEX_COMPANION_DISABLE_DOWNSTREAM_MCP: "1"
    };
  }

  #loadVendorModule(): Promise<VendorCodexModule> {
    this.#vendorModule ??= import(
      pathToFileURL(
        path.join(
          this.#projectRoot,
          "vendor/openai-codex-plugin-cc/plugins/codex/scripts/lib/codex.mjs"
        )
      ).href
    ) as Promise<VendorCodexModule>;
    return this.#vendorModule;
  }

  #loadVendorAppServer(): Promise<VendorAppServerModule> {
    this.#vendorAppServer ??= import(
      pathToFileURL(
        path.join(
          this.#projectRoot,
          "vendor/openai-codex-plugin-cc/plugins/codex/scripts/lib/app-server.mjs"
        )
      ).href
    ) as Promise<VendorAppServerModule>;
    return this.#vendorAppServer;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The entries of a settings table that are not switched off, each named with its kind. */
function switchedOn(table: unknown, kind: string): string[] {
  if (!isRecord(table)) return [];
  return Object.entries(table)
    .filter(([, settings]) => !(isRecord(settings) && settings.enabled === false))
    .map(([name]) => `${kind} ${name}`);
}

function normalizeProgress(event: string | VendorProgressEvent): BackendProgress {
  if (typeof event === "string") {
    return { message: event, phase: "running" };
  }
  return {
    message: event.message,
    phase: event.phase ?? "running",
    ...(event.threadId ? { threadId: event.threadId } : {}),
    ...(event.turnId ? { turnId: event.turnId } : {}),
    ...(event.logBody ? { fullText: event.logBody } : {})
  };
}

async function callVendor<T>(kind: "review" | "task" | "transfer", call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof CompanionError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const rpcCode = (error as { rpcCode?: unknown } | null)?.rpcCode;
    if (
      rpcCode === -32601 ||
      /does not support .*transfer|unsupported.*Codex|update Codex/i.test(message)
    ) {
      throw new CompanionError("CODEX_INCOMPATIBLE", message, { cause: error });
    }
    if (/authentication expired|not authenticated|run (?:codex )?login|login required/i.test(message)) {
      throw new CompanionError("CODEX_UNAUTHENTICATED", message, { cause: error });
    }
    const nodeCode = (error as NodeJS.ErrnoException | null)?.code;
    if (kind === "transfer" && ["ENOENT", "EACCES", "EPERM", "EISDIR"].includes(nodeCode ?? "")) {
      throw new CompanionError("TRANSFER_INVALID", message, { cause: error });
    }
    throw new CompanionError("CODEX_UNAVAILABLE", message, { cause: error });
  }
}
