import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { DatabaseSync } from "node:sqlite";

const LOCK_FILE = "daemon.lock.sqlite3";

/**
 * The right to be the one daemon of a state root, held as an exclusive lock on a small SQLite
 * file. The operating system drops the lock when the holding process ends, however it ends, so
 * a crash leaves nothing to clean up and nothing depends on telling whether a recorded pid
 * still belongs to the same process.
 */
export class DaemonLock {
  readonly #db: DatabaseSync;
  #released = false;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static acquire(stateRoot: string): DaemonLock {
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const root = path.resolve(stateRoot);
    const db = new DatabaseSync(path.join(root, LOCK_FILE));
    // No busy timeout: a lock that is held is the answer, not something to wait for.
    db.exec("PRAGMA busy_timeout = 0");
    try {
      db.exec("BEGIN EXCLUSIVE");
      // A file that cannot be opened for writing is opened read-only without complaint, and
      // an exclusive transaction on it only takes a shared lock. Writing inside the
      // transaction fails on such a file, so it can never pass for a held lock. Nothing is
      // committed: the transaction ends when the connection closes.
      db.exec("PRAGMA user_version = 1");
    } catch (error) {
      db.close();
      // SQLite's primary result code: 5 is "locked by someone else", 8 "read-only".
      const result = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
      if (result === 5) throw new Error(`Codex Companion is already running for ${root}.`, { cause: error });
      if (result === 8) {
        throw Object.assign(
          new Error(`The daemon lock file cannot be written, so it cannot lock anything: ${path.join(root, LOCK_FILE)}`, { cause: error }),
          { code: "LOCK_FILE_READONLY" }
        );
      }
      throw error;
    }
    try {
      refuseWhileAnEarlierVersionRuns(root);
    } catch (error) {
      db.close();
      throw error;
    }
    return new DaemonLock(db);
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    // Closing the connection ends its transaction and with it the lock.
    this.#db.close();
  }
}

/**
 * Versions before the SQLite lock recorded their daemon in `daemon.lock` as a pid and the
 * process start time that `ps` reported, and never see the lock above. A daemon of such a
 * version may still be running on this state root; starting beside it would end the workers of
 * its running jobs. Its record is trusted only while `ps` still reports the same start time
 * for that pid, as the earlier version itself checked. Where `ps` gives nothing (Windows, which
 * those versions did not support), no earlier daemon is assumed.
 */
function refuseWhileAnEarlierVersionRuns(root: string): void {
  let record: { pid?: unknown; processStarted?: unknown };
  try {
    record = JSON.parse(readFileSync(path.join(root, "daemon.lock"), "utf8")) as typeof record;
  } catch {
    return;
  }
  const { pid, processStarted } = record;
  if (typeof pid !== "number" || typeof processStarted !== "string" || processStarted === "") return;
  if (processStartTime(pid) !== processStarted) return;
  throw new Error(
    `An earlier version of Codex Companion is still running for ${root} (pid ${pid}). Stop it before starting this version.`
  );
}

function processStartTime(pid: number): string {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 2_000 }).trim();
  } catch {
    return "";
  }
}
