import type { BackendProbe, CodexBackend } from "./codex-backend.js";
import { CompanionError } from "../errors.js";

export type CompatibilityMode = "strict" | "warn";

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
      const warn = !compatible && this.#mode === "warn";
      const state: ReadinessState = {
        ...probe,
        compatible,
        supportedVersion: this.#supportedVersions.join(", "),
        supportedVersions: [...this.#supportedVersions],
        mode: this.#mode,
        // In warn mode an unvalidated version is still allowed to serve; readiness only
        // requires the backend to be available and authenticated.
        ready: probe.available && probe.authenticated && (compatible || this.#mode === "warn"),
        ...(warn
          ? {
              compatibilityWarning:
                `Codex ${probe.codexVersion} is not in the validated set ` +
                `(${this.#supportedVersions.join(", ")}); serving anyway because compatibility mode is "warn".`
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

  async requireReady(): Promise<ReadinessState> {
    const state = await this.probe();
    if (!state.available) throw new CompanionError("CODEX_UNAVAILABLE", `Codex backend unavailable: ${state.detail ?? "probe failed"}`);
    if (!state.compatible && this.#mode === "strict") {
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

function normalizeVersions(versions: string | string[]): string[] {
  const list = (Array.isArray(versions) ? versions : versions.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error("At least one supported Codex version is required.");
  return [...new Set(list)];
}
