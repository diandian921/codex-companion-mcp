import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * True when the module at `moduleUrl` is the script this process was started with.
 *
 * Both sides are compared as canonical file paths: the launch path may reach the file through
 * a symbolic link, contain characters a file URL escapes (such as a space), or use Windows
 * separators, none of which survive a textual comparison with `import.meta.url`.
 */
export function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync.native(fileURLToPath(moduleUrl)) === realpathSync.native(entry);
  } catch {
    return false;
  }
}
