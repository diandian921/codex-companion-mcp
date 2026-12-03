import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);
import {
  workspaceFingerprint
} from "../chunks/chunk-4FON7KOV.js";
import {
  AppServerBackend,
  classifyError,
  stopProcessTree
} from "../chunks/chunk-FKBSBFF5.js";

// src/jobs/worker-main.ts
import { rm, unlink } from "node:fs/promises";
var controller = new AbortController();
var disconnectKillTimer;
var finishing = false;
process.on("message", (raw) => {
  if (raw.type === "cancel") controller.abort(new Error("Worker cancelled by parent."));
});
process.once("disconnect", () => {
  if (finishing) return;
  controller.abort(new Error("Daemon IPC disconnected."));
  disconnectKillTimer = setTimeout(() => {
    try {
      if (stopProcessTree(process.pid, true)) return;
    } catch {
    }
    process.kill(process.pid, "SIGKILL");
  }, 4e3);
});
process.once("message", (raw) => {
  if (raw.type === "run") void run(raw);
  if (raw.type === "probe") void probe(raw);
});
async function probe(message) {
  const backend = new AppServerBackend(message.backend);
  const result = await backend.probe(message.codexHome ? { codexHome: message.codexHome } : {});
  finishing = true;
  if (disconnectKillTimer) clearTimeout(disconnectKillTimer);
  await sendFinal({ type: "probe", probe: result });
  if (process.connected) process.disconnect();
}
function sendFinal(message) {
  return new Promise((resolve) => {
    if (!process.send || !process.connected) return resolve();
    process.send(message, (error) => {
      if (error) console.error(`worker failed to send final message: ${error.message}`);
      resolve();
    });
  });
}
async function run(message) {
  let outgoing;
  try {
    if (message.type !== "run") throw new Error("Invalid worker message.");
    const backend = new AppServerBackend(message.backend);
    const progress = (event) => process.send?.({
      type: "progress",
      phase: event.phase,
      summary: event.message,
      ...event.threadId ? { threadId: event.threadId } : {},
      ...event.turnId ? { turnId: event.turnId } : {},
      ...event.fullText ? { fullText: event.fullText } : {}
    });
    if (message.job.tool === "review") {
      const before = workspaceFingerprint(message.job.repoRoot);
      const result = await backend.review({
        ...message.job.input,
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
          ...result.turnId ? { turnId: result.turnId } : {}
        }
      };
    } else if (["task", "resume", "adversarial_review"].includes(message.job.tool)) {
      const result = await backend.task({
        ...message.job.input,
        onProgress: progress,
        signal: controller.signal
      });
      outgoing = {
        type: "result",
        execution: { result, threadId: result.threadId, ...result.turnId ? { turnId: result.turnId } : {} }
      };
    } else if (message.job.tool === "transfer") {
      const input = message.job.input;
      try {
        const result = await backend.transfer({ ...input, onProgress: progress, signal: controller.signal });
        outgoing = { type: "result", execution: { result, threadId: result.threadId } };
      } finally {
        if (input.cleanupSource) await unlink(input.sourcePath).catch(() => void 0);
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
