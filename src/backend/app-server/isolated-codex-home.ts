import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  symlinkSync
} from "node:fs";
import path from "node:path";

export type IsolatedCodexHomeOptions = {
  hostCodexHome: string;
  runtimeCodexHome: string;
};

export function ensureIsolatedCodexHome(options: IsolatedCodexHomeOptions): string {
  const hostCodexHome = path.resolve(options.hostCodexHome);
  const runtimeCodexHome = path.resolve(options.runtimeCodexHome);
  if (hostCodexHome === runtimeCodexHome) {
    throw new Error("The isolated CODEX_HOME must differ from the host CODEX_HOME.");
  }

  const hostAuth = path.join(hostCodexHome, "auth.json");
  const runtimeAuth = path.join(runtimeCodexHome, "auth.json");
  const auth = lstatSync(hostAuth);
  if (!auth.isFile()) {
    throw new Error(`Host Codex authentication is not a regular file: ${hostAuth}`);
  }

  mkdirSync(runtimeCodexHome, { recursive: true, mode: 0o700 });
  chmodSync(runtimeCodexHome, 0o700);

  try {
    const current = lstatSync(runtimeAuth);
    if (!current.isSymbolicLink() || readlinkSync(runtimeAuth) !== hostAuth) {
      throw new Error(`Refusing to replace an unexpected isolated auth path: ${runtimeAuth}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    symlinkSync(hostAuth, runtimeAuth);
  }

  return runtimeCodexHome;
}
