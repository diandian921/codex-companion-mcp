import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

type LockRecord = { pid: number; processStarted: string; nonce: string };

export class DaemonLock {
  readonly #file: string;
  readonly #nonce: string;
  #released = false;

  private constructor(file: string, nonce: string) {
    this.#file = file;
    this.#nonce = nonce;
  }

  static acquire(stateRoot: string): DaemonLock {
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const file = path.join(path.resolve(stateRoot), "daemon.lock");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const nonce = randomUUID();
      try {
        const fd = openSync(file, "wx", 0o600);
        try {
          const record: LockRecord = {
            pid: process.pid,
            processStarted: processIdentity(process.pid),
            nonce
          };
          writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
        } finally {
          closeSync(fd);
        }
        return new DaemonLock(file, nonce);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = readRecord(file);
        if (existing && processIdentity(existing.pid) === existing.processStarted) {
          throw new Error(`Codex Companion is already running for ${path.resolve(stateRoot)} (pid ${existing.pid}).`);
        }
        try {
          unlinkSync(file);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
        }
      }
    }
    throw new Error("Could not acquire the Codex Companion daemon lock.");
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    if (readRecord(this.#file)?.nonce !== this.#nonce) return;
    try {
      unlinkSync(this.#file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function processIdentity(pid: number): string {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 2_000
    }).trim();
  } catch {
    return "";
  }
}

function readRecord(file: string): LockRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<LockRecord>;
    if (typeof value.pid !== "number" || typeof value.processStarted !== "string" || typeof value.nonce !== "string") {
      return undefined;
    }
    return value as LockRecord;
  } catch {
    return undefined;
  }
}
