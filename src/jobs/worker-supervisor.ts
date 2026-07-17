import { fork } from "node:child_process";
import path from "node:path";

import type { JobExecutor, JobExecutionResult } from "./job-scheduler.js";
import { CompanionError, isCompanionErrorCode } from "../errors.js";

export type WorkerBackendConfig = {
  projectRoot: string;
  probeCwd: string;
  hostCodexHome: string;
  runtimeCodexHome: string;
  runtimeHome: string;
};

type WorkerMessage =
  | { type: "progress"; phase: string; summary: string; threadId?: string; turnId?: string; fullText?: string }
  | { type: "result"; execution: JobExecutionResult }
  | { type: "error"; code?: string; message: string };

export function createWorkerExecutor(options: {
  workerEntry: string;
  backend: WorkerBackendConfig;
  killGraceMs?: number;
}): JobExecutor {
  return (job, signal, progress) =>
    new Promise<JobExecutionResult>((resolve, reject) => {
      const child = fork(path.resolve(options.workerEntry), [`--companion-job=${job.jobId}`], {
        detached: true,
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: minimalWorkerEnv(process.env)
      });
      if (child.pid) {
        progress({ phase: "starting", summary: "Worker process started.", workerPid: child.pid });
      }
      let settled = false;
      let stderr = "";
      let termTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        signal.removeEventListener("abort", abort);
        fn();
      };
      const killGroup = (signalName: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, signalName);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      };
      const abort = () => {
        if (child.connected) child.send({ type: "cancel" });
        termTimer = setTimeout(() => {
          killGroup("SIGTERM");
          killTimer = setTimeout(() => killGroup("SIGKILL"), 1_000);
        }, options.killGraceMs ?? 3_000);
      };
      signal.addEventListener("abort", abort, { once: true });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-8_000);
      });
      child.on("message", (raw: WorkerMessage) => {
        if (raw.type === "progress") {
          progress({
            phase: raw.phase,
            summary: raw.summary,
            ...(raw.threadId ? { threadId: raw.threadId } : {}),
            ...(raw.turnId ? { turnId: raw.turnId } : {}),
            ...(raw.fullText ? { fullText: raw.fullText } : {})
          });
        }
        if (raw.type === "result") finish(() => resolve(raw.execution));
        if (raw.type === "error") {
          finish(() => reject(
            isCompanionErrorCode(raw.code)
              ? new CompanionError(raw.code, raw.message)
              : new Error(raw.message)
          ));
        }
      });
      child.on("error", (error) => finish(() => reject(error)));
      child.on("exit", (code, exitSignal) => {
        if (signal.aborted) finish(() => reject(signal.reason ?? new Error("Worker cancelled.")));
        else if (!settled) {
          const detail = stderr.trim();
          finish(() => reject(new Error(`Worker exited (${exitSignal ?? code}).${detail ? ` ${detail}` : ""}`)));
        }
      });
      child.send({ type: "run", job, backend: options.backend });
    });
}

function minimalWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "NODE_EXTRA_CA_CERTS"];
  return Object.fromEntries(allowed.flatMap((key) => (env[key] ? [[key, env[key]]] : [])));
}
