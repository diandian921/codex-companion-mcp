import { execFileSync } from "node:child_process";

import { JobStore } from "./job-store.js";

export function terminateStaleWorkers(store: JobStore, workerEntryName: string): number[] {
  const terminated: number[] = [];
  for (const job of store.listRunning()) {
    if (!job.workerPid) continue;
    const command = processCommand(job.workerPid);
    const marker = `--companion-job=${job.jobId}`;
    if (!command.includes(workerEntryName) || !command.includes(marker)) continue;
    try {
      process.kill(-job.workerPid, "SIGKILL");
      terminated.push(job.workerPid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  return terminated;
}

function processCommand(pid: number): string {
  try {
    return execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 2_000
    }).trim();
  } catch {
    return "";
  }
}
