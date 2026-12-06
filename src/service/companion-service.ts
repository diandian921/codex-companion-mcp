import type { ClientProfile } from "../auth/token-authenticator.js";
import type {
  CodexBackend,
  CodexHome,
  BackendReviewRequest,
  BackendTaskRequest
} from "../backend/codex-backend.js";
import { mcpServerProblem, type ReadinessGate } from "../backend/readiness-gate.js";
import { JobScheduler } from "../jobs/job-scheduler.js";
import type { JobExecutor } from "../jobs/job-scheduler.js";
import { JobStore, type JobEvent, type JobRecord, type JobStatus, type JobTool } from "../jobs/job-store.js";
import { HostPathPolicy, isWithin, WorkspacePolicy, type PathPolicy } from "../policy/workspace-policy.js";
import type { UploadStore } from "../transfer/upload-store.js";
import { resolveHostTranscript } from "../transfer/transcript-policy.js";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { rm } from "node:fs/promises";
import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { ArtifactIntegrityError, type ArtifactEncoding, type ArtifactStore } from "../artifacts/artifact-store.js";
import { resolveRepositoryRoot } from "../policy/repository-root.js";
import { CompanionError } from "../errors.js";
import { workspaceFingerprint } from "../jobs/workspace-fingerprint.js";

export type RecentJobSummary = {
  jobId: string;
  kind: JobTool;
  status: JobStatus;
  shared: boolean;
  threadId?: string;
  createdAt: string;
  updatedAt: string;
  summary?: string;
};

export class CompanionService {
  readonly #store: JobStore;
  readonly #scheduler: JobScheduler;
  readonly #policy: WorkspacePolicy;
  readonly #uploadStore: UploadStore | undefined;
  readonly #transcriptRoot: string;
  readonly #artifactStore: ArtifactStore | undefined;
  readonly #hostPolicy = new HostPathPolicy();
  // What each configured client may reach: the policy that places its paths, the host
  // directories it is limited to (none: no limit beyond the policy), and its jobs' Codex home.
  readonly #clients = new Map<
    string,
    { policy: PathPolicy; roots: string[] | undefined; codexHome: CodexHome; mcpServers: string[] }
  >();
  readonly #backgroundTasks = new Set<Promise<void>>();
  #started = false;

  constructor(options: {
    backend: CodexBackend;
    store: JobStore;
    policy: WorkspacePolicy;
    executor?: JobExecutor;
    readinessFor?: (home: CodexHome) => ReadinessGate;
    uploadStore?: UploadStore;
    transcriptRoot?: string;
    artifactStore?: ArtifactStore;
    onExecutionError?: (error: unknown) => void;
  }) {
    this.#store = options.store;
    this.#policy = options.policy;
    this.#uploadStore = options.uploadStore;
    this.#transcriptRoot = options.transcriptRoot ?? path.join(os.homedir(), ".claude", "projects");
    this.#artifactStore = options.artifactStore;
    const inlineExecutor: JobExecutor = async (job, signal, progress) => {
      const onProgress = (event: { phase: string; message: string; threadId?: string; turnId?: string; fullText?: string }) =>
        progress({
          phase: event.phase,
          summary: event.message,
          ...(event.threadId ? { threadId: event.threadId } : {}),
          ...(event.turnId ? { turnId: event.turnId } : {}),
          ...(event.fullText ? { fullText: event.fullText } : {})
        });
      if (job.tool === "review") {
        const result = await options.backend.review({
          ...(job.input as BackendReviewRequest),
          onProgress,
          signal
        });
        return { result, threadId: result.threadId, ...(result.turnId ? { turnId: result.turnId } : {}) };
      }
      if (["task", "resume", "adversarial_review"].includes(job.tool)) {
        const result = await options.backend.task({
          ...(job.input as BackendTaskRequest),
          onProgress,
          signal
        });
        return { result, threadId: result.threadId, ...(result.turnId ? { turnId: result.turnId } : {}) };
      }
      if (job.tool === "transfer") {
        const input = job.input as {
          cwd: string;
          sourcePath: string;
          cleanupSource?: boolean;
          cleanupRoot?: string;
        };
        try {
          const result = await options.backend.transfer({ ...input, onProgress, signal });
          return { result, threadId: result.threadId };
        } finally {
          if (input.cleanupSource) await unlink(input.sourcePath).catch(() => undefined);
          if (input.cleanupRoot) await rm(input.cleanupRoot, { recursive: true, force: true });
        }
      }
      throw new Error(`Unsupported job tool: ${job.tool}`);
    };
    const executor = options.executor ?? inlineExecutor;
    const guardedExecutor: JobExecutor = async (job, signal, progress) => {
      const input = job.input as { cwd?: unknown; codexHome?: unknown; mcpServers?: unknown } | undefined;
      const inputCwd = input?.cwd;
      // The job says which kind of client queued it, so that it is checked the same way after
      // a restart, before its client has made another request.
      const policy = input?.codexHome === "host" ? this.#hostPolicy : this.#policy;
      const currentCwd = policy.resolve(typeof inputCwd === "string" ? inputCwd : job.repoRoot);
      const currentRoot = resolveRepositoryRoot(currentCwd);
      if (currentRoot !== job.repoRoot) throw new Error("Workspace changed after the Job was queued.");
      if (options.readinessFor) {
        try {
          const home = input?.codexHome === "host" ? "host" : "isolated";
          const readiness = options.readinessFor(home);
          const state = await readiness.requireReady(job.tool === "review" ? "review" : "full", signal);
          signal.throwIfAborted();
          const mcpServers = Array.isArray(input?.mcpServers) ? input.mcpServers : [];
          if (mcpServerProblem(state.contract, mcpServers)) {
            // What the home defines may have changed since Codex was last asked, as it does when an
            // operator adds a server and then gives a client a token naming it.
            const fresh = await readiness.probe({ force: true });
            signal.throwIfAborted();
            const problem = mcpServerProblem(fresh.contract, mcpServers);
            if (problem) throw new CompanionError("CODEX_INCOMPATIBLE", problem);
          }
        } catch (error) {
          if (job.tool === "transfer") await this.#cleanupTransfer(job).catch(() => undefined);
          throw error;
        }
      }
      return executor(job, signal, progress);
    };
    this.#scheduler = new JobScheduler(this.#store, guardedExecutor, {
      ...(options.onExecutionError ? { onExecutionError: options.onExecutionError } : {})
    });
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    for (const job of this.#store.listQueued()) this.#scheduler.enqueue(job.jobId);
  }

  /**
   * Say what `clientId` may reach. A sandboxed client needs at least one root; a local client
   * with none may use any host directory.
   */
  configureClient(
    clientId: string,
    allowedRoots: string[],
    maxActiveJobs: number,
    profile: ClientProfile = "sandboxed",
    mcpServers: string[] = []
  ): void {
    if (profile === "local") {
      const roots = allowedRoots.map((root) => this.#hostPolicy.resolve(root));
      this.#clients.set(clientId, {
        policy: this.#hostPolicy,
        roots: roots.length > 0 ? roots : undefined,
        codexHome: "host",
        mcpServers: []
      });
    } else {
      if (allowedRoots.length === 0) throw new Error("Client must have at least one allowed root.");
      this.#clients.set(clientId, {
        policy: this.#policy,
        roots: allowedRoots.map((root) => this.#policy.resolve(root)),
        codexHome: "isolated",
        mcpServers: [...mcpServers]
      });
    }
    this.#scheduler.setClientLimit(clientId, maxActiveJobs);
  }

  async submitTransfer(
    ownerClientId: string,
    input: { cwd: string; sourcePath?: string; uploadId?: string }
  ): Promise<JobRecord> {
    if (Boolean(input.sourcePath) === Boolean(input.uploadId)) {
      throw new CompanionError("TRANSFER_INVALID", "Provide exactly one of sourcePath or uploadId.");
    }
    const cwd = this.#resolveClientPath(ownerClientId, input.cwd);
    const repoRoot = resolveRepositoryRoot(cwd);
    if (!this.#uploadStore) throw new CompanionError("TRANSFER_INVALID", "Transcript upload is not configured.");
    const upload = input.uploadId
      ? this.#uploadStore.take(ownerClientId, input.uploadId)
      : await this.#uploadStore.ingest(
          ownerClientId,
          createReadStream(resolveHostTranscript(input.sourcePath as string, this.#transcriptRoot))
        );
    const sourcePath = upload.path;
    const job = this.#store.create({
      ownerClientId,
      tool: "transfer",
      repoRoot,
      input: {
        cwd,
        sourcePath,
        cleanupSource: true,
        cleanupRoot: upload.cleanupRoot,
        ...this.#homeOf(ownerClientId)
      }
    });
    this.#scheduler.enqueue(job.jobId);
    return job;
  }

  submitTask(
    ownerClientId: string,
    input: {
      cwd: string;
      prompt: string;
      readOnly?: boolean;
      model?: string;
      effort?: string;
      shared?: boolean;
    }
  ): JobRecord {
    return this.#submitCodexTask(ownerClientId, "task", input);
  }

  claimStopGate(
    ownerClientId: string,
    input: { cwd: string; sessionKey: string; fingerprint: string; prompt: string }
  ): { job: JobRecord; reused: boolean } {
    const digest = /^[a-f0-9]{64}$/;
    if (!digest.test(input.sessionKey) || !digest.test(input.fingerprint)) {
      throw new Error("Stop gate session key and fingerprint must be lowercase SHA-256 digests.");
    }
    const cwd = this.#resolveClientPath(ownerClientId, input.cwd);
    const repoRoot = resolveRepositoryRoot(cwd);
    const claimed = this.#store.claimStopGate({
      ownerClientId,
      sessionKey: input.sessionKey,
      fingerprint: stopGateFingerprint(repoRoot, input.fingerprint),
      repoRoot,
      input: { cwd, prompt: input.prompt, readOnly: true, ...this.#homeOf(ownerClientId) }
    });
    if (claimed.supersededJobId) this.#scheduler.cancel(claimed.supersededJobId);
    if (!claimed.reused) this.#scheduler.enqueue(claimed.job.jobId);
    return { job: claimed.job, reused: claimed.reused };
  }

  submitAdversarialReview(
    ownerClientId: string,
    input: { cwd: string; focus?: string; model?: string }
  ): JobRecord {
    const focus = input.focus?.trim() || "Challenge the implementation, tradeoffs, and hidden assumptions.";
    return this.#submitCodexTask(ownerClientId, "adversarial_review", {
      cwd: input.cwd,
      prompt: `Perform a strict read-only adversarial review of the current repository changes. ${focus} Return prioritized, concrete findings with file and line references. Do not modify files.`,
      readOnly: true,
      ...(input.model ? { model: input.model } : {})
    });
  }

  resume(
    ownerClientId: string,
    input: { jobId?: string; threadId?: string; prompt: string; readOnly?: boolean }
  ): JobRecord {
    const source = input.jobId
      ? this.#accessible(ownerClientId, input.jobId)
      : input.threadId
        ? this.#store.findAccessibleByThread(ownerClientId, input.threadId)
        : undefined;
    if (!source?.threadId) {
      throw new CompanionError("JOB_NOT_TERMINAL", "A completed owned job with a thread id is required.");
    }
    if (source.status === "queued" || source.status === "running") {
      throw new CompanionError("JOB_NOT_TERMINAL", "The source thread is still running and cannot be resumed concurrently.");
    }
    if (source.input === undefined) {
      throw new CompanionError(
        "JOB_NOT_TERMINAL",
        "The source Job metadata has expired; start a new task instead of resuming it."
      );
    }
    const sourceInput = (source.input ?? {}) as { readOnly?: boolean; cwd?: string; codexHome?: CodexHome };
    // A thread lives in the Codex home it was started in. Continuing it from the other home
    // would either not find it or run it with a configuration its owner was never given.
    if ((sourceInput.codexHome ?? "isolated") !== (this.#clients.get(ownerClientId)?.codexHome ?? "isolated")) {
      throw new CompanionError("FORBIDDEN", "This thread belongs to a client of another profile and cannot be resumed here.");
    }
    const sourceReadOnly =
      source.tool === "review" ||
      source.tool === "adversarial_review" ||
      source.tool === "transfer" ||
      sourceInput.readOnly === true;
    // Resume never escalates a read-only thread. Fail fast on an explicit write request instead
    // of silently downgrading it — the old behavior wasted a full run before the caller noticed.
    if (sourceReadOnly && input.readOnly === false) {
      throw new CompanionError(
        "FORBIDDEN",
        "Resume cannot escalate a read-only thread to write. Start a new task with readOnly:false to produce writes, " +
          "or use export_result to save an existing result to the workspace."
      );
    }
    return this.#submitCodexTask(ownerClientId, "resume", {
      cwd: sourceInput.cwd ?? source.repoRoot,
      prompt: input.prompt,
      readOnly: sourceReadOnly || input.readOnly === true,
      resumeThreadId: source.threadId
    });
  }

  submitReview(
    ownerClientId: string,
    input: { cwd: string; target: BackendReviewRequest["target"]; model?: string; shared?: boolean }
  ): JobRecord {
    const cwd = this.#resolveClientPath(ownerClientId, input.cwd);
    const repoRoot = resolveRepositoryRoot(cwd);
    const job = this.#store.create({
      ownerClientId,
      tool: "review",
      repoRoot,
      ...(input.shared === undefined ? {} : { shared: input.shared }),
      input: {
        cwd,
        target: input.target,
        ...(input.model ? { model: input.model } : {}),
        ...this.#homeOf(ownerClientId)
      }
    });
    this.#scheduler.enqueue(job.jobId);
    return job;
  }

  status(ownerClientId: string, jobId: string): JobRecord {
    return this.#owned(ownerClientId, jobId);
  }

  /** The latest progress event of an owned job, if it has reported any. */
  latestEvent(ownerClientId: string, jobId: string): JobEvent | undefined {
    this.#owned(ownerClientId, jobId);
    return this.#store.lastEvent(jobId);
  }

  /** How long a finished job's result stays available. */
  get resultRetentionMs(): number {
    return this.#store.resultTtlMs;
  }

  // Save an existing owned Job's result text (or last partial) into the workspace, so a report
  // that already exists in durable state never needs a rerun just to land on disk. Owner-scoped
  // and constrained to the client's allowed roots by the same workspace policy as every task.
  exportResult(ownerClientId: string, jobId: string, destinationPath: string): { path: string; bytes: number } {
    const job = this.#owned(ownerClientId, jobId);
    const text = extractResultText(job);
    if (text === undefined) {
      throw new CompanionError("JOB_NOT_TERMINAL", "This job has no result or partial text to export yet.");
    }
    const { hostPath: target, clientPath } = this.#locateClientPath(ownerClientId, destinationPath);
    try {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text, { mode: 0o644 });
    } catch (error) {
      // File-system errors name the host path; report the failure in the client's namespace.
      const reason = (error as NodeJS.ErrnoException).code ?? "write failed";
      throw new CompanionError("INTERNAL_ERROR", `Could not write the result to ${clientPath}: ${reason}`, {
        cause: error
      });
    }
    return { path: clientPath, bytes: Buffer.byteLength(text) };
  }

  // Recovery-only discovery for clients that lost the jobId (e.g. a disconnect before the
  // original tools/call returned). Owner-scoped and deliberately redacted: it returns only
  // ids, kind, status and timestamps — never prompts, source, transcripts or results — and it
  // neither re-runs nor auto-attaches to any job.
  recentJobs(
    ownerClientId: string,
    input: { cwd?: string; states?: JobStatus[]; limit?: number } = {}
  ): { jobs: RecentJobSummary[] } {
    const repoRoot = input.cwd
      ? resolveRepositoryRoot(this.#resolveClientPath(ownerClientId, input.cwd))
      : undefined;
    const jobs = this.#store
      .recentByOwner(ownerClientId, {
        ...(repoRoot ? { repoRoot } : {}),
        ...(input.states ? { states: input.states } : {}),
        ...(input.limit === undefined ? {} : { limit: input.limit })
      })
      .map((job): RecentJobSummary => ({
        jobId: job.jobId,
        kind: job.tool,
        status: job.status,
        shared: job.shared,
        ...(job.threadId ? { threadId: job.threadId } : {}),
        createdAt: job.createdAt,
        updatedAt: job.finishedAt ?? job.startedAt ?? job.createdAt,
        ...(job.errorCode ? { summary: job.errorCode } : {})
      }));
    return { jobs };
  }

  async waitStatus(
    ownerClientId: string,
    jobId: string,
    options: { waitMs?: number; afterSeq?: number } = {}
  ): Promise<{ job: JobRecord; events: JobEvent[]; nextSeq: number }> {
    const waitMs = Math.min(Math.max(options.waitMs ?? 0, 0), 30_000);
    const afterSeq = Math.max(options.afterSeq ?? 0, 0);
    const deadline = Date.now() + waitMs;
    while (true) {
      const job = this.#owned(ownerClientId, jobId);
      const events = this.#store.events(jobId, afterSeq);
      if (events.length > 0 || isTerminal(job) || Date.now() >= deadline) {
        return {
          job,
          events,
          nextSeq: events.at(-1)?.seq ?? afterSeq
        };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, deadline - Date.now())));
    }
  }

  result(ownerClientId: string, jobId: string): JobRecord {
    const job = this.#owned(ownerClientId, jobId);
    if (!["completed", "failed", "cancelled", "interrupted"].includes(job.status)) {
      throw new CompanionError("JOB_NOT_TERMINAL", `Job is not terminal: ${job.status}`);
    }
    if (job.status === "completed" && job.result === undefined) {
      throw new CompanionError("JOB_NOT_TERMINAL", "Job result has expired.");
    }
    // A completed result supersedes the streamed recovery copy. Returning both can inflate one
    // MCP event by several MiB even when the final result itself has already been artifactized.
    const serialized = serializeArtifactPayload(job);
    const { result: _result, partialResult: _partialResult, ...metadata } = job;
    if (!this.#artifactStore || Buffer.byteLength(serialized) <= 512 * 1024) {
      return {
        ...metadata,
        ...(job.result === undefined ? {} : { result: job.result }),
        ...(job.result === undefined && job.partialResult !== undefined
          ? { partialResult: job.partialResult }
          : {})
      };
    }
    const artifact = this.#artifactStore.put(job.jobId, serialized);
    return {
      ...metadata,
      result: {
        artifact,
        preview: serialized.slice(0, 4_000),
        note:
          "Full result: read it with the artifact tool (encoding \"utf8\" returns text chunks), " +
          "or save it into the workspace with export_result and read the file."
      }
    };
  }

  artifact(
    ownerClientId: string,
    artifactId: string,
    offset = 0,
    limit = 65_536,
    encoding: ArtifactEncoding = "base64"
  ) {
    const job = this.#owned(ownerClientId, artifactId);
    if (!this.#artifactStore) throw new Error("Artifact storage is not configured.");
    try {
      // Fast path: read the file written once by result(); do not re-serialize per chunk.
      return this.#artifactStore.read(artifactId, offset, limit, encoding);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof ArtifactIntegrityError)) {
        throw error;
      }
      // Missing or corrupt artifacts are rebuilt from the still-durable result. The database is
      // the source of truth; the artifact directory is a bounded, verifiable materialization.
      const serialized = serializeArtifactPayload(job);
      if (!serialized) throw new CompanionError("JOB_NOT_TERMINAL", "Job result has expired.");
      this.#artifactStore.put(job.jobId, serialized);
      return this.#artifactStore.read(artifactId, offset, limit, encoding);
    }
  }

  async cancel(ownerClientId: string, jobId: string): Promise<{ state: string; job: JobRecord }> {
    const original = this.#owned(ownerClientId, jobId);
    const state = this.#scheduler.cancel(jobId);
    if (original.tool === "transfer") {
      if (state === "cancelled") await this.#cleanupTransfer(original);
      else if (state === "cancelling") this.#trackBackground(this.#cleanupTransferWhenTerminal(jobId));
    }
    return { state, job: this.#store.require(jobId) };
  }

  async shutdown(timeoutMs?: number): Promise<void> {
    await this.#scheduler.shutdown(timeoutMs);
    await Promise.allSettled([...this.#backgroundTasks]);
  }

  async #cleanupTransferWhenTerminal(jobId: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const job = this.#store.require(jobId);
      if (isTerminal(job)) {
        await this.#cleanupTransfer(job);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async #cleanupTransfer(job: JobRecord): Promise<void> {
    const input = job.input as { cleanupRoot?: unknown; cleanupSource?: unknown; sourcePath?: unknown } | undefined;
    if (typeof input?.cleanupRoot === "string") {
      await rm(input.cleanupRoot, { recursive: true, force: true });
    } else if (input?.cleanupSource && typeof input.sourcePath === "string") {
      await unlink(input.sourcePath).catch(() => undefined);
    }
  }

  #trackBackground(task: Promise<void>): void {
    this.#backgroundTasks.add(task);
    void task.then(
      () => this.#backgroundTasks.delete(task),
      () => this.#backgroundTasks.delete(task)
    );
  }

  #resolveClientPath(clientId: string, requested: string): string {
    return this.#locateClientPath(clientId, requested).hostPath;
  }

  // The part of a job's input that says which Codex home it runs with. The isolated home is
  // what a job without this part gets, so only the other one is written down.
  #homeOf(clientId: string): { codexHome?: "host" } {
    return this.#clients.get(clientId)?.codexHome === "host" ? { codexHome: "host" } : {};
  }

  // The MCP servers a job of this client switches on. They run on the host as its user, outside
  // the sandbox Codex gives the turn, so only a job that may write gets them: a read-only one
  // stays read-only.
  #mcpServersOf(clientId: string): { mcpServers?: string[] } {
    const names = this.#clients.get(clientId)?.mcpServers ?? [];
    return names.length > 0 ? { mcpServers: [...names] } : {};
  }

  #locateClientPath(clientId: string, requested: string): { hostPath: string; clientPath: string } {
    const client = this.#clients.get(clientId);
    const roots = client?.roots;
    const located = (client?.policy ?? this.#policy).locate(requested);
    const candidate = located.hostPath;
    if (roots) {
      if (!roots.some((root) => isWithin(root, candidate))) {
        throw new CompanionError("PATH_OUTSIDE_ROOT", "Requested path is outside this client's allowed roots.");
      }
    }
    return located;
  }

  #owned(ownerClientId: string, jobId: string): JobRecord {
    const job = this.#store.require(jobId);
    if (job.ownerClientId !== ownerClientId) {
      throw new CompanionError("FORBIDDEN", "Job does not belong to this client.");
    }
    return job;
  }

  #accessible(ownerClientId: string, jobId: string): JobRecord {
    const job = this.#store.require(jobId);
    if (job.ownerClientId !== ownerClientId && !job.shared) {
      throw new CompanionError("FORBIDDEN", "Job does not belong to this client and is not shared.");
    }
    return job;
  }

  #submitCodexTask(
    ownerClientId: string,
    tool: "task" | "resume" | "adversarial_review",
    input: BackendTaskRequest & { shared?: boolean }
  ): JobRecord {
    const cwd = this.#resolveClientPath(ownerClientId, input.cwd);
    const repoRoot = resolveRepositoryRoot(cwd);
    const job = this.#store.create({
      ownerClientId,
      tool,
      repoRoot,
      ...(input.shared === undefined ? {} : { shared: input.shared }),
      input: {
        cwd,
        prompt: input.prompt,
        ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
        ...(input.resumeThreadId ? { resumeThreadId: input.resumeThreadId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...this.#homeOf(ownerClientId),
        ...(tool !== "adversarial_review" && input.readOnly !== true ? this.#mcpServersOf(ownerClientId) : {})
      }
    });
    this.#scheduler.enqueue(job.jobId);
    return job;
  }
}

function isTerminal(job: JobRecord): boolean {
  return ["completed", "failed", "cancelled", "interrupted"].includes(job.status);
}

function extractResultText(job: JobRecord): string | undefined {
  const result = job.result as Record<string, unknown> | undefined;
  const primary =
    typeof result?.reviewText === "string" ? result.reviewText
      : typeof result?.finalMessage === "string" ? result.finalMessage
        : undefined;
  if (primary) return primary;
  if (job.partialResult) return job.partialResult;
  if (result !== undefined) return JSON.stringify(result, null, 2);
  return undefined;
}

function serializeArtifactPayload(job: JobRecord): string {
  const payload = job.result === undefined
    ? job.partialResult === undefined ? undefined : { partialResult: job.partialResult }
    : job.result;
  return payload === undefined ? "" : JSON.stringify(payload);
}

function stopGateFingerprint(repoRoot: string, clientFingerprint: string): string {
  try {
    return createHash("sha256")
      .update(clientFingerprint)
      .update("\0")
      .update(workspaceFingerprint(repoRoot))
      .digest("hex");
  } catch {
    // Preserve Stop gate support for non-Git workspaces. The client fingerprint still
    // invalidates the lease when the assistant response changes.
    return clientFingerprint;
  }
}
