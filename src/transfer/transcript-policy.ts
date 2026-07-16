import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export function resolveHostTranscript(sourcePath: string, transcriptRoot: string): string {
  if (!path.isAbsolute(sourcePath) || path.extname(sourcePath) !== ".jsonl") {
    throw new Error("Claude transcript must be an absolute .jsonl path.");
  }
  const root = realpathSync.native(transcriptRoot);
  const source = realpathSync.native(sourcePath);
  const relative = path.relative(root, source);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Transcript path is outside the configured Claude projects directory.");
  }
  if (!statSync(source).isFile()) throw new Error("Transcript is not a regular file.");
  return source;
}
