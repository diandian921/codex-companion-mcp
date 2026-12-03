import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

// Windows tools are started from the system folder, not looked up on PATH: the daemon runs
// with whatever PATH it was given, and these calls decide which processes get killed.
const system32 = () => path.join(process.env.SystemRoot || "C:\\Windows", "System32");

/**
 * Stop the process `pid` and every process it started. Returns false when no such process
 * exists.
 *
 * On POSIX `pid` must lead its own process group, as a child started `detached` does; the
 * whole group is signalled, SIGTERM unless `force`. Windows has neither process groups nor a
 * signal a windowless process can handle, so the tree is found through parent links and always
 * ended at once: a polite request has to reach the process some other way first, as the
 * daemon's cancel message to a worker does. A process whose parent has already exited is no
 * longer part of that tree, and false can also mean that part of the tree ended by itself
 * while it was being stopped.
 */
export function stopProcessTree(pid: number, force: boolean): boolean {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }
  const result = spawnSync(path.join(system32(), "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 10_000
  });
  if (result.error) throw result.error;
  // 128: no process with that id.
  if (result.status === 128) return false;
  if (result.status !== 0) throw new Error(`taskkill exited ${result.status} for process ${pid}.`);
  return true;
}

/**
 * The command line the process `pid` was started with, or an empty string when the process
 * does not exist or cannot be inspected. Callers use it to make sure a recorded pid still
 * belongs to the process they started before acting on it.
 */
export function processCommandLine(pid: number): string {
  try {
    if (process.platform !== "win32") {
      return execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
        encoding: "utf8",
        timeout: 2_000
      }).trim();
    }
    return execFileSync(
      path.join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}').CommandLine`],
      { encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
  } catch {
    return "";
  }
}
