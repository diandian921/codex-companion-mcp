import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";

export function resolveRepositoryRoot(cwd: string): string {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1024 * 1024
    }).trim();
    return realpathSync(root);
  } catch {
    return path.resolve(cwd);
  }
}
