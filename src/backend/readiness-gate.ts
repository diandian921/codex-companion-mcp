import { addAbortListener } from "node:events";

import type { BackendContract, BackendProbe, CodexBackend, CodexOperation } from "./codex-backend.js";
import { CompanionError } from "../errors.js";

// How much an operator holds Codex to the versions this gateway was validated with. Whatever the
// mode, Codex must also keep the contract the probe checks; see `contractProblem`.
export const compatibilityModes = ["strict", "review-warn", "warn"] as const;
export type CompatibilityMode = (typeof compatibilityModes)[number];

export function allowsUnvalidatedVersion(mode: CompatibilityMode, operation: CodexOperation): boolean {
  return mode === "warn" || (mode === "review-warn" && operation === "review");
}

/**
 * Why Codex cannot run `operation` whatever its version, or undefined when nothing it reported
 * stands in the way. A Codex that lacks a method an operation calls would fail it part-way, and
 * one that keeps downstream MCP servers or plugins switched on in the isolated home would give
 * every job there what it must not have. Parts Codex could not report do not stop anything.
 */
export function contractProblem(contract: BackendContract | undefined, operation: CodexOperation): string | undefined {
  if (contract?.enabledDownstream?.length) {
    return (
      `The isolated Codex home still has ${contract.enabledDownstream.join(", ")} switched on, ` +
      "which its jobs must not load; Codex did not apply the settings that switch them off. " +
      "In the isolated home's config.toml, remove them or set `enabled = false`: a client's " +
      "jobs switch on only the MCP servers its token names."
    );
  }
  if (contract?.appsSwitchedOn) {
    return (
      "The isolated Codex still adds the MCP server for the apps of the signed-in account: it did " +
      "not apply `-c features.apps=false`. Use a Codex version that does (0.144.1 and 0.172.0 do)."
    );
  }
  const missing = contract?.missingMethods?.[operation] ?? [];
  if (missing.length > 0) return `This Codex lacks app-server methods the gateway calls: ${missing.join(", ")}.`;
  return undefined;
}

/**
 * Why a job cannot switch on `names`, if it cannot: Codex will not start when told to switch on
 * an MCP server the home does not define. Without a list of what is defined, nothing is said.
 */
export function mcpServerProblem(contract: BackendContract | undefined, names: readonly unknown[]): string | undefined {
  if (names.length === 0 || !contract?.mcpServers) return undefined;
  const defined = new Set(contract.mcpServers);
  const missing = names.filter((name) => typeof name !== "string" || !defined.has(name));
  if (missing.length === 0) return undefined;
  return (
    `This client may use MCP servers the isolated Codex home does not define: ${missing.join(", ")}. ` +
    "Define them in its config.toml with `enabled = false`, or give the client a token without them."
  );
}

/** What an operator should know about the contract check that stops nothing by itself. */
function contractNotes(contract: BackendContract | undefined): string[] {
  const notes: string[] = [];
  const fullOnly = contract?.missingMethods?.full.filter((method) => !contract.missingMethods?.review.includes(method));
  if (fullOnly?.length && !contract?.missingMethods?.review.length) {
    notes.push(`Only native read-only review can start: this Codex lacks ${fullOnly.join(", ")}.`);
  }
  if (contract?.unchecked?.length) notes.push(`Not checked: ${contract.unchecked.join(" ")}`);
  return notes;
}

export type ReadinessState = BackendProbe & {
  ready: boolean;
  compatible: boolean;
  supportedVersion: string;
  supportedVersions: string[];
  mode: CompatibilityMode;
  compatibilityWarning?: string;
};

export type ReadinessGateOptions = {
  readyTtlMs?: number;
  failureTtlMs?: number;
  mode?: CompatibilityMode;
  now?: () => number;
};

export class ReadinessGate {
  readonly #backend: Pick<CodexBackend, "probe">;
  readonly #supportedVersions: string[];
  readonly #mode: CompatibilityMode;
  readonly #readyTtlMs: number;
  readonly #failureTtlMs: number;
  readonly #now: () => number;
  #pending: Promise<ReadinessState> | undefined;
  #state?: ReadinessState;
  #updatedAt = Number.NEGATIVE_INFINITY;

  constructor(
    backend: Pick<CodexBackend, "probe">,
    supportedVersions: string | string[] = "0.144.1",
    options: ReadinessGateOptions = {}
  ) {
    this.#backend = backend;
    this.#supportedVersions = normalizeVersions(supportedVersions);
    this.#mode = options.mode ?? "strict";
    this.#readyTtlMs = options.readyTtlMs ?? 60_000;
    this.#failureTtlMs = options.failureTtlMs ?? 5_000;
    this.#now = options.now ?? Date.now;
    void this.refresh().catch(() => undefined);
  }

  snapshot(): ReadinessState | undefined {
    if (this.#isStale()) void this.refresh().catch(() => undefined);
    return this.#state;
  }

  async refresh(): Promise<ReadinessState> {
    if (this.#pending) return this.#pending;
    const pending = this.#backend.probe().then((probe) => {
      const compatible = this.#supportedVersions.includes(probe.codexVersion);
      const reviewAllowed = compatible || allowsUnvalidatedVersion(this.#mode, "review");
      const blocked = contractProblem(probe.contract, "review");
      const warnings = [
        ...(!compatible && reviewAllowed
          ? [
              `Codex ${probe.codexVersion} is not in the validated set ` +
                `(${this.#supportedVersions.join(", ")}).` +
                (this.#mode === "review-warn"
                  ? " Only native read-only review can start Codex on this version."
                  : blocked
                    ? ""
                    : ' The daemon is serving anyway because compatibility mode is "warn".')
            ]
          : []),
        ...(blocked ? [blocked] : []),
        ...contractNotes(probe.contract)
      ];
      const state: ReadinessState = {
        ...probe,
        compatible,
        supportedVersion: this.#supportedVersions.join(", "),
        supportedVersions: [...this.#supportedVersions],
        mode: this.#mode,
        ready: probe.available && probe.authenticated && reviewAllowed && !blocked,
        ...(warnings.length > 0 ? { compatibilityWarning: warnings.join(" ") } : {})
      };
      this.#state = state;
      this.#updatedAt = this.#now();
      return state;
    });
    this.#pending = pending;
    try {
      return await pending;
    } finally {
      if (this.#pending === pending) this.#pending = undefined;
    }
  }

  async probe(options: { force?: boolean } = {}): Promise<ReadinessState> {
    if (this.#pending) return this.#pending;
    if (options.force || this.#isStale()) return this.refresh();
    return this.#state as ReadinessState;
  }

  invalidate(): void {
    this.#updatedAt = Number.NEGATIVE_INFINITY;
  }

  async requireReady(operation: CodexOperation = "full", signal?: AbortSignal): Promise<ReadinessState> {
    signal?.throwIfAborted();
    const pending = this.probe();
    const state = signal ? await waitWithAbort(pending, signal) : await pending;
    if (!state.available) throw new CompanionError("CODEX_UNAVAILABLE", `Codex backend unavailable: ${state.detail ?? "probe failed"}`);
    if (!state.compatible && !allowsUnvalidatedVersion(this.#mode, operation)) {
      throw new CompanionError(
        "CODEX_INCOMPATIBLE",
        `Codex ${state.codexVersion} is unsupported; expected one of ${this.#supportedVersions.join(", ")}. ` +
          `Set CODEX_COMPANION_CODEX_VERSION_MODE=warn to serve anyway after validating manually.`
      );
    }
    const problem = contractProblem(state.contract, operation);
    if (problem) throw new CompanionError("CODEX_INCOMPATIBLE", `Codex ${state.codexVersion}: ${problem}`);
    if (!state.authenticated) throw new CompanionError("CODEX_UNAUTHENTICATED", "Host Codex is not authenticated.");
    return state;
  }

  #isStale(): boolean {
    if (!this.#state) return true;
    const ttl = this.#state.ready ? this.#readyTtlMs : this.#failureTtlMs;
    return this.#now() - this.#updatedAt >= ttl;
  }
}

async function waitWithAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function normalizeVersions(versions: string | string[]): string[] {
  const list = (Array.isArray(versions) ? versions : versions.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error("At least one supported Codex version is required.");
  return [...new Set(list)];
}
