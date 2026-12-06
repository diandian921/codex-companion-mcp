// The Codex home a run uses: `isolated` is the daemon's own, which shares only the sign-in
// with the host; `host` is the host user's, with their configuration, as a local client gets.
export type CodexHome = "isolated" | "host";

export type BackendProbe = {
  available: boolean;
  authenticated: boolean;
  codexVersion: string;
  backend: "app-server";
  detail?: string;
  // What the installed Codex was seen to do of what this gateway relies on, whatever its version.
  contract?: BackendContract;
};

/** The kinds of operation that need different parts of Codex: a native review, or anything. */
export type CodexOperation = "review" | "full";

export type BackendContract = {
  // The app-server methods each kind of operation calls that this Codex does not offer. Absent
  // when Codex could not say which methods it offers.
  missingMethods?: Record<CodexOperation, string[]>;
  // The downstream MCP servers and plugins still switched on in the isolated Codex home, where a
  // job must load none. Absent for the host's home, and when Codex could not say.
  enabledDownstream?: string[];
  // Whether the isolated Codex still adds the MCP server for the apps of the signed-in account,
  // which only `features.apps` switches off. Absent when it does not, or when Codex could not say.
  appsSwitchedOn?: true;
  // Every MCP server the isolated home defines, switched on or not: the names a client's jobs
  // may switch on. Absent for the host's home, and when Codex could not say.
  mcpServers?: string[];
  // Why each part that could not be checked was not.
  unchecked?: string[];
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
  codexHome?: CodexHome;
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
  codexHome?: CodexHome;
  // MCP servers of the isolated home to switch on for this turn. Set by the service from the
  // client's record, never from what a caller asked for.
  mcpServers?: string[];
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
  codexHome?: CodexHome;
  cleanupSource?: boolean;
  cleanupRoot?: string;
  onProgress?: (event: BackendProgress) => void;
  signal?: AbortSignal;
};

export type BackendTransferResult = { threadId: string; stderr: string };

export interface CodexBackend {
  probe(options?: { codexHome?: CodexHome }): Promise<BackendProbe>;
  review(request: BackendReviewRequest): Promise<BackendReviewResult>;
  task(request: BackendTaskRequest): Promise<BackendTaskResult>;
  transfer(request: BackendTransferRequest): Promise<BackendTransferResult>;
}
