import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type {
  BackendProbe,
  BackendProgress,
  BackendReviewRequest,
  BackendReviewResult,
  BackendTaskRequest,
  BackendTaskResult,
  BackendTransferRequest,
  BackendTransferResult,
  CodexHome,
  CodexBackend
} from "../codex-backend.js";
import { ensureIsolatedCodexHome } from "./isolated-codex-home.js";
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
};

export class AppServerBackend implements CodexBackend {
  readonly #projectRoot: string;
  readonly #probeCwd: string;
  readonly #codexBin: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #hostCodexHome: string;
  readonly #runtimeCodexHome: string;
  readonly #runtimeHome: string;
  #vendorModule?: Promise<VendorCodexModule>;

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
      const auth = await vendor.getCodexAuthStatus(this.#probeCwd, { env: this.#codexEnv(options.codexHome) });
      return {
        available: auth.available,
        authenticated: auth.loggedIn,
        codexVersion: version.version,
        backend: "app-server",
        detail: auth.detail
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
      env: this.#codexEnv(request.codexHome),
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

  #codexEnv(home: CodexHome = "isolated"): NodeJS.ProcessEnv {
    // The host's own Codex, as the host user would run it. The home is named outright so that
    // the run does not depend on what the daemon happened to inherit.
    if (home === "host") return { ...this.#env, CODEX_HOME: this.#hostCodexHome };
    return this.#isolatedEnv();
  }

  #isolatedEnv(): NodeJS.ProcessEnv {
    const codexHome = ensureIsolatedCodexHome({
      hostCodexHome: this.#hostCodexHome,
      runtimeCodexHome: this.#runtimeCodexHome
    });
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
