import { rmSync, symlinkSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";

const directories: string[] = [];

after(() => {
  const left: string[] = [];
  for (const directory of directories) {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      left.push(`${directory} (${(error as NodeJS.ErrnoException).code ?? error})`);
    }
  }
  // Something in these directories is still open: a test left a file handle or a process.
  if (left.length > 0) throw new Error(`Could not remove: ${left.join(", ")}`);
});

/**
 * Remove `directory` once every test in the file, with all of its hooks, has finished.
 *
 * A test's `after` hooks run in the order they were registered, so a removal registered before
 * the hook that closes a database or stops a process inside the directory runs while the file
 * is still open. POSIX allows removing an open file; Windows refuses.
 */
export function removeAfterTests(directory: string): void {
  directories.push(directory);
}

/**
 * Whether this account may create symbolic links. On Windows that takes administrator rights
 * or Developer Mode; a test of behaviour around links has nothing to exercise without it.
 */
export const canSymlink: boolean = (() => {
  const directory = mkdtempSync(path.join(tmpdir(), "companion-symlink-probe-"));
  try {
    symlinkSync(path.join(directory, "target"), path.join(directory, "link"));
    return true;
  } catch (error) {
    // Only a refusal for lack of privilege means "may not"; anything else is a real failure.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
})();

export const SYMLINKS_UNAVAILABLE = "this account may not create symbolic links";
