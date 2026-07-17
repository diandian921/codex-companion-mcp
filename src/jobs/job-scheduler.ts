import type { JobRecord } from "./job-store.js";
import { JobStore } from "./job-store.js";
import { classifyError } from "../errors.js";

export type JobExecutionResult = {
  result: unknown;
  threadId?: string;
  turnId?: string;
};

export type JobProgress = {
  phase: string;
  summary: string;
  threadId?: string;
  turnId?: string;
  workerPid?: number;
  fullText?: string;
};

export type JobExecutor = (
  job: JobRecord,
  signal: AbortSignal,
  progress: (event: JobProgress) => void
) => Promise<JobExecutionResult>;

type ActiveJob = {
  controller: AbortController;
  repoRoot: string;
  ownerClientId: string;
  threadId?: string;
};

export class JobScheduler {
  readonly #store: JobStore;
  readonly #executor: JobExecutor;
  readonly #maxGlobal: number;
  readonly #maxPerClient: number;
  readonly #onExecutionError: ((error: unknown) => void) | undefined;
  readonly #queue: string[] = [];
  readonly #active = new Map<string, ActiveJob>();
  readonly #activeRepos = new Set<string>();
  readonly #activeThreads = new Set<string>();
  #activeTransfer = false;
  readonly #activeByClient = new Map<string, number>();
  readonly #clientLimits = new Map<string, number>();
  #drainScheduled = false;
  #shuttingDown = false;

  constructor(
    store: JobStore,
    executor: JobExecutor,
    options: { maxGlobal?: number; maxPerClient?: number; onExecutionError?: (error: unknown) => void } = {}
  ) {
    this.#store = store;
    this.#executor = executor;
    this.#maxGlobal = options.maxGlobal ?? 2;
    this.#maxPerClient = options.maxPerClient ?? 1;
    this.#onExecutionError = options.onExecutionError;
  }

  enqueue(jobId: string): void {
    if (this.#shuttingDown) throw new Error("Scheduler is shutting down.");
    const job = this.#store.require(jobId);
    if (job.status !== "queued") throw new Error(`Cannot enqueue a ${job.status} job.`);
    if (!this.#queue.includes(jobId) && !this.#active.has(jobId)) this.#queue.push(jobId);
    this.#scheduleDrain();
  }

  setClientLimit(clientId: string, limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > this.#maxGlobal) {
      throw new Error(`Client active job limit must be between 1 and ${this.#maxGlobal}.`);
    }
    this.#clientLimits.set(clientId, limit);
    this.#scheduleDrain();
  }

  cancel(jobId: string): "cancelled" | "cancelling" | "terminal" {
    const job = this.#store.require(jobId);
    if (job.status === "queued" || job.status === "interrupted") {
      const index = this.#queue.indexOf(jobId);
      if (index >= 0) this.#queue.splice(index, 1);
      this.#store.transition(jobId, "cancelled", {
        errorCode: "CANCELLED",
        errorMessage: "Cancelled before execution."
      });
      return "cancelled";
    }
    if (job.status === "running") {
      this.#active.get(jobId)?.controller.abort(new Error("Job cancelled by client."));
      return "cancelling";
    }
    return job.status === "cancelled" ? "cancelled" : "terminal";
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    this.#shuttingDown = true;
    for (const active of this.#active.values()) {
      active.controller.abort(new Error("Daemon is shutting down."));
    }
    const deadline = Date.now() + timeoutMs;
    while (this.#active.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (this.#active.size > 0) throw new Error("Timed out waiting for active workers to stop.");
  }

  #scheduleDrain(): void {
    if (this.#shuttingDown) return;
    if (this.#drainScheduled) return;
    this.#drainScheduled = true;
    queueMicrotask(() => {
      this.#drainScheduled = false;
      this.#drain();
    });
  }

  #drain(): void {
    while (this.#active.size < this.#maxGlobal) {
      const firstTransferIndex = this.#queue.findIndex(
        (queuedId) => this.#store.require(queuedId).tool === "transfer"
      );
      const index = this.#queue.findIndex((jobId, queueIndex) => {
        if (firstTransferIndex >= 0 && queueIndex > firstTransferIndex) return false;
        const job = this.#store.require(jobId);
        const threadId = resumeThreadId(job);
        return (
          !this.#activeTransfer &&
          (job.tool !== "transfer" || this.#active.size === 0) &&
          !this.#activeRepos.has(job.repoRoot) &&
          (!threadId || !this.#activeThreads.has(threadId)) &&
          (this.#activeByClient.get(job.ownerClientId) ?? 0) <
            (this.#clientLimits.get(job.ownerClientId) ?? this.#maxPerClient)
        );
      });
      if (index < 0) return;
      const [jobId] = this.#queue.splice(index, 1);
      if (jobId) void this.#run(jobId);
    }
  }

  async #run(jobId: string): Promise<void> {
    const queued = this.#store.require(jobId);
    const threadId = resumeThreadId(queued);
    const controller = new AbortController();
    this.#active.set(jobId, {
      controller,
      repoRoot: queued.repoRoot,
      ownerClientId: queued.ownerClientId,
      ...(threadId ? { threadId } : {})
    });
    this.#activeRepos.add(queued.repoRoot);
    if (threadId) this.#activeThreads.add(threadId);
    if (queued.tool === "transfer") this.#activeTransfer = true;
    this.#activeByClient.set(
      queued.ownerClientId,
      (this.#activeByClient.get(queued.ownerClientId) ?? 0) + 1
    );
    this.#store.transition(jobId, "running");

    try {
      const job = this.#store.require(jobId);
      const execution = await this.#executor(job, controller.signal, (event) => {
        if (event.threadId || event.turnId || event.workerPid) {
          this.#store.updateRuntime(jobId, event);
        }
        if (event.fullText) this.#store.setPartialResult(jobId, event.fullText);
        this.#store.appendEvent(jobId, event.phase, event.summary);
      });
      if (controller.signal.aborted) {
        this.#transitionAborted(jobId);
      } else {
        this.#store.transition(jobId, "completed", {
          result: execution.result,
          ...(execution.threadId ? { threadId: execution.threadId } : {}),
          ...(execution.turnId ? { turnId: execution.turnId } : {})
        });
      }
    } catch (error) {
      if (controller.signal.aborted) {
        this.#transitionAborted(jobId);
      } else {
        this.#onExecutionError?.(error);
        const classified = classifyError(error);
        this.#store.transition(jobId, "failed", {
          errorCode: classified.code,
          errorMessage: classified.message
        });
      }
    } finally {
      this.#active.delete(jobId);
      this.#activeRepos.delete(queued.repoRoot);
      if (threadId) this.#activeThreads.delete(threadId);
      if (queued.tool === "transfer") this.#activeTransfer = false;
      const nextCount = (this.#activeByClient.get(queued.ownerClientId) ?? 1) - 1;
      if (nextCount === 0) this.#activeByClient.delete(queued.ownerClientId);
      else this.#activeByClient.set(queued.ownerClientId, nextCount);
      this.#scheduleDrain();
    }
  }

  #transitionAborted(jobId: string): void {
    if (this.#shuttingDown) {
      this.#store.transition(jobId, "interrupted", {
        errorCode: "DAEMON_SHUTDOWN",
        errorMessage: "Daemon stopped while the job was running."
      });
    } else {
      this.#store.transition(jobId, "cancelled", {
        errorCode: "CANCELLED",
        errorMessage: "Job cancelled by client."
      });
    }
  }
}

function resumeThreadId(job: JobRecord): string | undefined {
  const value = (job.input as { resumeThreadId?: unknown } | undefined)?.resumeThreadId;
  return typeof value === "string" && value ? value : undefined;
}
