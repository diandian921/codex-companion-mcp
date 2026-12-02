import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);

// src/jobs/workspace-fingerprint.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, openSync, readSync, closeSync, readlinkSync } from "node:fs";
import path from "node:path";
function workspaceFingerprint(cwd) {
  const root = gitText(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const hash = createHash("sha256");
  hash.update(gitBuffer(root, ["rev-parse", "HEAD"]));
  hash.update("\0status\0");
  hash.update(gitBuffer(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  hash.update("\0worktree-diff\0");
  hash.update(gitBuffer(root, ["diff", "--binary", "--no-ext-diff"]));
  hash.update("\0index-diff\0");
  hash.update(gitBuffer(root, ["diff", "--cached", "--binary", "--no-ext-diff"]));
  const untracked = gitBuffer(root, ["ls-files", "--others", "--exclude-standard", "-z"]).toString("utf8").split("\0").filter(Boolean).sort();
  for (const relative of untracked) {
    const file = path.join(root, relative);
    hash.update("\0untracked\0").update(relative).update("\0");
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      hash.update("symlink\0").update(readlinkSync(file));
    } else if (stat.isFile()) {
      hash.update("file\0");
      hashFile(hash, file);
    } else {
      hash.update(`other:${stat.mode}\0`);
    }
  }
  return hash.digest("hex");
}
function gitText(cwd, args) {
  return gitBuffer(cwd, args).toString("utf8");
}
function gitBuffer(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
}
function hashFile(hash, file) {
  const fd = openSync(file, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    for (; ; ) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes === 0) return;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    closeSync(fd);
  }
}

export {
  workspaceFingerprint
};
