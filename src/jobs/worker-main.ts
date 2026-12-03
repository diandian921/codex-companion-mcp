import { AppServerBackend } from "../backend/app-server/app-server-backend.js";
import type { BackendProbe, BackendReviewRequest, BackendTaskRequest, CodexHome } from "../backend/codex-backend.js";
import type { BackendTransferRequest } from "../backend/codex-backend.js";
import { rm, unlink } from "node:fs/promises";
import type { JobRecord } from "./job-store.js";
import type { WorkerBackendConfig } from "./worker-supervisor.js";
import { workspaceFingerprint } from "./workspace-fingerprint.js";
import { classifyError } from "../errors.js";
import { stopProcessTree } from "../platform/process-tree.js";

type RunMessage = { type: "run"; job: JobRecord; backend: WorkerBackendConfig };
// Whether Codex is ready, asked of a worker because finding out starts Codex synchronously.
type ProbeMessage = { type: "probe"; backend: WorkerBackendConfig; codexHome?: CodexHome };

const controller = new AbortController();
let disconnectKillTimer: NodeJS.Timeout | undefined;
// True once we begin our own teardown, so our deliberate process.disconnect() is not mistaken
// for the daemon dying and does not arm the kill of our own process tree below.
let finishing = false;

process.on("message", (raw: RunMessage | { type: "cancel" }) => {
  if (raw.type === "cancel") controller.abort(new Error("Worker cancelled by parent."));
});
process.once("disconnect", () => {
  if (finishing) return;
  controller.abort(new Error("Daemon IPC disconnected."));
  disconnectKillTimer = setTimeout(() => {
    try {
      if (stopProcessTree(process.pid, true)) return;
    } catch {
      // Fall through: at least this process must not outlive the daemon.
    }
    process.kill(process.pid, "SIGKILL");
  }, 4_000);
});

process.once("message", (raw: RunMessage | ProbeMessage | { type: "cancel" }) => {
  if (raw.type === "run") void run(raw);
  if (raw.type === "probe") void probe(raw);
});

async function probe(message: ProbeMessage): Promise<void> {
  const backend = new AppServerBackend(message.backend);
  const result = await backend.probe(message.codexHome ? { codexHome: message.codexHome } : {});
  finishing = true;
  if (disconnectKillTimer) clearTimeout(disconnectKillTimer);
  await sendFinal({ type: "probe", probe: result });
  if (process.connected) process.disconnect();
}

type OutgoingMessage =
  | { type: "result"; execution: unknown }
  | { type: "probe"; probe: BackendProbe }
  | { type: "error"; code?: string; message: string };

// Send the final (potentially multi-megabyte) message and resolve only after the IPC channel
// has flushed it. Disconnecting before the flush completes silently drops large messages, which
// is exactly how long Codex results were being lost.
function sendFinal(message: OutgoingMessage): Promise<void> {
  return new Promise((resolve) => {
    if (!process.send || !process.connected) return resolve();
    process.send(message, (error: Error | null) => {
      if (error) console.error(`worker failed to send final message: ${error.message}`);
      resolve();
    });
  });
}

async function run(message: RunMessage): Promise<void> {
  let outgoing: OutgoingMessage;
  try {
    if (message.type !== "run") throw new Error("Invalid worker message.");
    const backend = new AppServerBackend(message.backend);
    const progress = (event: { phase: string; message: string; threadId?: string; turnId?: string; fullText?: string }) =>
      process.send?.({
        type: "progress",
        phase: event.phase,
        summary: event.message,
        ...(event.threadId ? { threadId: event.threadId } : {}),
        ...(event.turnId ? { turnId: event.turnId } : {}),
        ...(event.fullText ? { fullText: event.fullText } : {})
      });
    if (message.job.tool === "review") {
      const before = workspaceFingerprint(message.job.repoRoot);
      const result = await backend.review({
        ...(message.job.input as BackendReviewRequest),
        onProgress: progress,
        signal: controller.signal
      });
      const after = workspaceFingerprint(message.job.repoRoot);
      outgoing = {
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
      };
    } else if (["task", "resume", "adversarial_review"].includes(message.job.tool)) {
      const result = await backend.task({
        ...(message.job.input as BackendTaskRequest),
        onProgress: progress,
        signal: controller.signal
      });
      outgoing = {
        type: "result",
        execution: { result, threadId: result.threadId, ...(result.turnId ? { turnId: result.turnId } : {}) }
      };
    } else if (message.job.tool === "transfer") {
      const input = message.job.input as BackendTransferRequest;
      try {
        const result = await backend.transfer({ ...input, onProgress: progress, signal: controller.signal });
        outgoing = { type: "result", execution: { result, threadId: result.threadId } };
      } finally {
        if (input.cleanupSource) await unlink(input.sourcePath).catch(() => undefined);
        if (input.cleanupRoot) await rm(input.cleanupRoot, { recursive: true, force: true });
      }
    } else {
      throw new Error(`Unsupported worker tool: ${message.job.tool}`);
    }
  } catch (error) {
    const classified = classifyError(error);
    outgoing = { type: "error", code: classified.code, message: classified.message };
  }
  finishing = true;
  if (disconnectKillTimer) clearTimeout(disconnectKillTimer);
  await sendFinal(outgoing);
  if (process.connected) process.disconnect();
}
