import { AppServerBackend } from "../backend/app-server/app-server-backend.js";
import type { BackendReviewRequest, BackendTaskRequest } from "../backend/codex-backend.js";
import type { BackendTransferRequest } from "../backend/codex-backend.js";
import { rm, unlink } from "node:fs/promises";
import type { JobRecord } from "./job-store.js";
import type { WorkerBackendConfig } from "./worker-supervisor.js";
import { workspaceFingerprint } from "./workspace-fingerprint.js";
import { classifyError } from "../errors.js";

type RunMessage = { type: "run"; job: JobRecord; backend: WorkerBackendConfig };

const controller = new AbortController();
let disconnectKillTimer: NodeJS.Timeout | undefined;

process.on("message", (raw: RunMessage | { type: "cancel" }) => {
  if (raw.type === "cancel") controller.abort(new Error("Worker cancelled by parent."));
});
process.once("disconnect", () => {
  controller.abort(new Error("Daemon IPC disconnected."));
  disconnectKillTimer = setTimeout(() => {
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {
      process.kill(process.pid, "SIGKILL");
    }
  }, 4_000);
});

process.once("message", (raw: RunMessage | { type: "cancel" }) => {
  if (raw.type === "run") void run(raw);
});

async function run(message: RunMessage): Promise<void> {
  try {
    if (message.type !== "run") throw new Error("Invalid worker message.");
    const backend = new AppServerBackend(message.backend);
    const progress = (event: { phase: string; message: string; threadId?: string; turnId?: string }) =>
      process.send?.({
        type: "progress",
        phase: event.phase,
        summary: event.message,
        ...(event.threadId ? { threadId: event.threadId } : {}),
        ...(event.turnId ? { turnId: event.turnId } : {})
      });
    if (message.job.tool === "review") {
      const before = workspaceFingerprint(message.job.repoRoot);
      const result = await backend.review({
        ...(message.job.input as BackendReviewRequest),
        onProgress: progress,
        signal: controller.signal
      });
      const after = workspaceFingerprint(message.job.repoRoot);
      process.send?.({
        type: "result",
        execution: {
          result: {
            ...result,
            workspaceBefore: before,
            workspaceAfter: after,
            workspaceDrifted: before !== after
          },
          threadId: result.threadId,
          ...(result.turnId ? { turnId: result.turnId } : {})
        }
      });
    } else if (["task", "resume", "adversarial_review"].includes(message.job.tool)) {
      const result = await backend.task({
        ...(message.job.input as BackendTaskRequest),
        onProgress: progress,
        signal: controller.signal
      });
      process.send?.({
        type: "result",
        execution: { result, threadId: result.threadId, ...(result.turnId ? { turnId: result.turnId } : {}) }
      });
    } else if (message.job.tool === "transfer") {
      const input = message.job.input as BackendTransferRequest;
      try {
        const result = await backend.transfer({ ...input, onProgress: progress });
        process.send?.({ type: "result", execution: { result, threadId: result.threadId } });
      } finally {
        if (input.cleanupSource) await unlink(input.sourcePath).catch(() => undefined);
        if (input.cleanupRoot) await rm(input.cleanupRoot, { recursive: true, force: true });
      }
    } else {
      throw new Error(`Unsupported worker tool: ${message.job.tool}`);
    }
  } catch (error) {
    const classified = classifyError(error);
    process.send?.({ type: "error", code: classified.code, message: classified.message });
  } finally {
    if (disconnectKillTimer) clearTimeout(disconnectKillTimer);
    if (process.connected) process.disconnect();
  }
}
