import type { JobRecord, JobStatus, JobTool } from "../jobs/job-store.js";

/**
 * Stable, redacted representation of a Job exposed to MCP clients.
 *
 * JobRecord is a persistence/execution entity and deliberately stays behind the
 * service boundary: it can contain prompts, host paths, worker pids and result
 * bodies.  Callers only need lifecycle metadata here and fetch terminal output
 * explicitly through the result tool.
 */
export type JobStatusView = {
  jobId: string;
  tool: JobTool;
  status: JobStatus;
  shared: boolean;
  resultAvailable: boolean;
  threadId?: string;
  turnId?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
};

export type JobResultView = JobStatusView & {
  result?: unknown;
  partialResult?: string;
};

export function toJobStatusView(job: JobRecord): JobStatusView {
  return {
    jobId: job.jobId,
    tool: job.tool,
    status: job.status,
    shared: job.shared,
    resultAvailable: job.result !== undefined || job.partialResult !== undefined,
    ...(job.threadId ? { threadId: job.threadId } : {}),
    ...(job.turnId ? { turnId: job.turnId } : {}),
    ...(job.errorCode ? { errorCode: job.errorCode } : {}),
    ...(job.errorMessage ? { errorMessage: job.errorMessage } : {}),
    createdAt: job.createdAt,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {})
  };
}

export function toJobResultView(job: JobRecord): JobResultView {
  return {
    ...toJobStatusView(job),
    ...(job.result === undefined ? {} : { result: job.result }),
    ...(job.partialResult === undefined ? {} : { partialResult: job.partialResult })
  };
}
