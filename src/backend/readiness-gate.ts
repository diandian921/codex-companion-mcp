import type { BackendProbe, CodexBackend } from "./codex-backend.js";
import { CompanionError } from "../errors.js";

export type ReadinessState = BackendProbe & {
  ready: boolean;
  compatible: boolean;
  supportedVersion: string;
};

export class ReadinessGate {
  readonly #backend: CodexBackend;
  readonly #supportedVersion: string;
  readonly #readyTtlMs: number;
  readonly #failureTtlMs: number;
  readonly #now: () => number;
  #pending: Promise<ReadinessState> | undefined;
  #state?: ReadinessState;
  #updatedAt = Number.NEGATIVE_INFINITY;

  constructor(
    backend: CodexBackend,
    supportedVersion = "0.144.1",
    options: { readyTtlMs?: number; failureTtlMs?: number; now?: () => number } = {}
  ) {
    this.#backend = backend;
    this.#supportedVersion = supportedVersion;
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
      const compatible = probe.codexVersion === this.#supportedVersion;
      const state = {
        ...probe,
        compatible,
        supportedVersion: this.#supportedVersion,
        ready: probe.available && probe.authenticated && compatible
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
    if (!state.compatible) {
      throw new CompanionError("CODEX_INCOMPATIBLE", `Codex ${state.codexVersion} is unsupported; expected ${state.supportedVersion}.`);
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
