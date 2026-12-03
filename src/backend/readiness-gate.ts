import { addAbortListener } from "node:events";

import type { BackendProbe, CodexBackend } from "./codex-backend.js";
import { CompanionError } from "../errors.js";

export const compatibilityModes = ["strict", "review-warn", "warn"] as const;
export type CompatibilityMode = (typeof compatibilityModes)[number];

export function allowsUnvalidatedVersion(mode: CompatibilityMode, operation: "review" | "full"): boolean {
  return mode === "warn" || (mode === "review-warn" && operation === "review");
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
      const state: ReadinessState = {
        ...probe,
        compatible,
        supportedVersion: this.#supportedVersions.join(", "),
        supportedVersions: [...this.#supportedVersions],
        mode: this.#mode,
        ready: probe.available && probe.authenticated && reviewAllowed,
        ...(!compatible && reviewAllowed
          ? {
              compatibilityWarning:
                `Codex ${probe.codexVersion} is not in the validated set ` +
                `(${this.#supportedVersions.join(", ")}). ` +
                (this.#mode === "review-warn"
                  ? "Only native read-only review can start Codex on this version."
                  : 'The daemon is serving anyway because compatibility mode is "warn".')
            }
          : {})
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

  async requireReady(operation: "review" | "full" = "full", signal?: AbortSignal): Promise<ReadinessState> {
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
