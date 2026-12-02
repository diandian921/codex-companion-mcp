import type { JobRecord } from "../jobs/job-store.js";

/** The MCP extension through which a client follows a long-running call as a task. */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

// How often a client is asked to look again; Claude Code uses the same value by default.
const POLL_INTERVAL_MS = 2_000;

export type TaskStatus = "working" | "completed" | "failed" | "cancelled";

/** A job as the tasks extension describes it. The task id is the job id. */
export type JobTask = {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
  result?: unknown;
  error?: { code: number; message: string };
};

/**
 * Describe `job` as a task.
 *
 * The extension keeps two kinds of failure apart, and so does this mapping. A job whose Codex
 * run failed did finish: its task is `completed` and carries the outcome, which says it is an
 * error. A job the daemon lost on a restart has no outcome at all: that task has `failed`.
 *
 * `progress` is the job's latest progress note and when it was written. `outcome` builds the
 * tool result of a finished job and is only called for one. `retentionMs` is how long a
 * finished job's result is kept.
 */
export function toJobTask(
  job: JobRecord,
  options: { progress?: { message: string; at: string } | undefined; retentionMs: number; outcome: () => unknown }
): JobTask {
  const finishedAt = job.finishedAt;
  const task = {
    taskId: job.jobId,
    createdAt: job.createdAt,
    lastUpdatedAt: finishedAt ?? options.progress?.at ?? job.startedAt ?? job.createdAt,
    // Counted from creation, as the extension defines it; unknown until the job has finished.
    ttlMs: finishedAt ? Date.parse(finishedAt) - Date.parse(job.createdAt) + options.retentionMs : null,
    pollIntervalMs: POLL_INTERVAL_MS
  };
  // A task that ends without an outcome can still have text Codex wrote before it stopped.
  // The task has no field for it, so its message says where that text is.
  const partial = job.partialResult === undefined
    ? ""
    : ` A partial result is kept: call \`result\` with jobId ${job.jobId}.`;
  switch (job.status) {
    case "queued":
    case "running":
      return { ...task, status: "working", statusMessage: options.progress?.message ?? job.status };
    case "completed":
    case "failed":
      return { ...task, status: "completed", result: options.outcome() };
    case "cancelled":
      return { ...task, status: "cancelled", statusMessage: `${job.errorMessage ?? "Cancelled."}${partial}` };
    case "interrupted": {
      const message = `${job.errorMessage ?? "The job was interrupted before it finished."}${partial}`;
      // -32603 is JSON-RPC's internal error: the run was lost on the server's side.
      return { ...task, status: "failed", statusMessage: message, error: { code: -32603, message } };
    }
  }
}
