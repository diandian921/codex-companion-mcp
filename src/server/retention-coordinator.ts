import type { ArtifactStore } from "../artifacts/artifact-store.js";
import type { JobStore } from "../jobs/job-store.js";
import type { UploadStore } from "../transfer/upload-store.js";

export type RetentionSweep = {
  redactedJobs: number;
  removedArtifacts: number;
  removedLeases: number;
  removedUploads: number;
};

/** Runs bounded retention maintenance for a long-lived daemon. */
export class RetentionCoordinator {
  readonly #store: JobStore;
  readonly #artifactStore: ArtifactStore;
  readonly #uploadStore: UploadStore;
  readonly #intervalMs: number;
  readonly #onError: (error: unknown) => void;
  #timer: NodeJS.Timeout | undefined;
  #active: Promise<void> | undefined;

  constructor(options: {
    store: JobStore;
    artifactStore: ArtifactStore;
    uploadStore: UploadStore;
    intervalMs?: number;
    onError?: (error: unknown) => void;
  }) {
    this.#store = options.store;
    this.#artifactStore = options.artifactStore;
    this.#uploadStore = options.uploadStore;
    this.#intervalMs = options.intervalMs ?? 60 * 60 * 1_000;
    this.#onError = options.onError ?? (() => undefined);
    if (!Number.isSafeInteger(this.#intervalMs) || this.#intervalMs <= 0) {
      throw new Error("Retention interval must be a positive integer.");
    }
  }

  start(): void {
    if (this.#timer) return;
    this.#run();
    this.#timer = setInterval(() => this.#run(), this.#intervalMs);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#active;
  }

  async sweep(): Promise<RetentionSweep> {
    const expiredJobIds = this.#store.expiredResultJobIds();
    for (const jobId of expiredJobIds) this.#artifactStore.remove(jobId);
    const redactedJobs = this.#store.pruneExpiredResults();
    const removedLeases = this.#store.pruneExpiredStopGateLeases();
    const removedUploads = await this.#uploadStore.sweepExpired();
    return {
      redactedJobs,
      removedArtifacts: expiredJobIds.length,
      removedLeases,
      removedUploads
    };
  }

  #run(): void {
    if (this.#active) return;
    this.#active = this.sweep()
      .then(() => undefined, (error) => this.#onError(error))
      .finally(() => {
        this.#active = undefined;
      });
  }
}
