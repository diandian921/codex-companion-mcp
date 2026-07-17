import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { CompanionError } from "../errors.js";

export function resolveHostTranscript(sourcePath: string, transcriptRoot: string): string {
  if (!path.isAbsolute(sourcePath) || path.extname(sourcePath) !== ".jsonl") {
    throw new CompanionError("TRANSFER_INVALID", "Claude transcript must be an absolute .jsonl path.");
  }
  try {
    const root = realpathSync.native(transcriptRoot);
    const source = realpathSync.native(sourcePath);
    const relative = path.relative(root, source);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new CompanionError("TRANSFER_INVALID", "Transcript path is outside the configured Claude projects directory.");
    }
    if (!statSync(source).isFile()) throw new CompanionError("TRANSFER_INVALID", "Transcript is not a regular file.");
    return source;
  } catch (error) {
    if (error instanceof CompanionError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new CompanionError("TRANSFER_INVALID", `Could not read Claude transcript: ${message}`, { cause: error });
  }
}
