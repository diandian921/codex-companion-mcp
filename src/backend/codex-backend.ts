export type BackendProbe = {
  available: boolean;
  authenticated: boolean;
  codexVersion: string;
  backend: "app-server";
  detail?: string;
};

export type BackendProgress = {
  message: string;
  phase: string;
  threadId?: string;
  turnId?: string;
  // Full text of a completed assistant message (vendor logBody), persisted as the job's
  // partial result so a crash/kill during finalize still yields the last complete message.
  fullText?: string;
};

export type ReviewTarget =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; commit: string }
  | { type: "custom"; instructions: string };

export type BackendReviewRequest = {
  cwd: string;
  target: ReviewTarget;
  model?: string;
  onProgress?: (event: BackendProgress) => void;
  signal?: AbortSignal;
};

export type BackendReviewResult = {
  status: number;
  threadId: string;
  sourceThreadId?: string;
  turnId?: string;
  reviewText: string;
  reasoningSummary?: string;
  stderr: string;
  workspaceBefore?: string;
  workspaceAfter?: string;
  workspaceDrifted?: boolean;
};

export type BackendTaskRequest = {
  cwd: string;
  prompt: string;
  readOnly?: boolean;
  resumeThreadId?: string;
  model?: string;
  effort?: string;
  onProgress?: (event: BackendProgress) => void;
  signal?: AbortSignal;
};

export type BackendTaskResult = {
  status: number;
  threadId: string;
  turnId?: string;
  finalMessage: string;
  reasoningSummary?: string;
  stderr: string;
  touchedFiles: string[];
  commandExecutions: unknown[];
};

export type BackendTransferRequest = {
  cwd: string;
  sourcePath: string;
  cleanupSource?: boolean;
  cleanupRoot?: string;
  onProgress?: (event: BackendProgress) => void;
  signal?: AbortSignal;
};

export type BackendTransferResult = { threadId: string; stderr: string };

export interface CodexBackend {
  probe(): Promise<BackendProbe>;
  review(request: BackendReviewRequest): Promise<BackendReviewResult>;
  task(request: BackendTaskRequest): Promise<BackendTaskResult>;
  transfer(request: BackendTransferRequest): Promise<BackendTransferResult>;
}
