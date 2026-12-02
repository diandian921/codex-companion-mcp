import { processCommandLine, stopProcessTree } from "../platform/process-tree.js";
import { JobStore } from "./job-store.js";

export function terminateStaleWorkers(store: JobStore, workerEntryName: string): number[] {
  const terminated: number[] = [];
  for (const job of store.listRunning()) {
    if (!job.workerPid) continue;
    const command = processCommandLine(job.workerPid);
    const marker = `--companion-job=${job.jobId}`;
    if (!command.includes(workerEntryName) || !command.includes(marker)) continue;
    if (stopProcessTree(job.workerPid, true)) terminated.push(job.workerPid);
  }
  return terminated;
}
