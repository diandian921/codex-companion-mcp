import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

export class WorkspacePolicyError extends Error {
  readonly code: "PATH_OUTSIDE_ROOT" | "SYMLINK_ESCAPE";

  constructor(code: "PATH_OUTSIDE_ROOT" | "SYMLINK_ESCAPE", message: string) {
    super(message);
    this.name = "WorkspacePolicyError";
    this.code = code;
  }
}

export type WorkspacePolicyOptions = {
  hostRoot: string;
  clientRoots: string[];
};

export class WorkspacePolicy {
  readonly #hostRoot: string;
  readonly #canonicalHostRoot: string;
  readonly #clientRoots: string[];

  constructor(options: WorkspacePolicyOptions) {
    this.#hostRoot = path.resolve(options.hostRoot);
    this.#canonicalHostRoot = realpathSync.native(this.#hostRoot);
    this.#clientRoots = [
      ...new Set([
        ...options.clientRoots.map((root) => path.resolve(root)),
        this.#hostRoot,
        this.#canonicalHostRoot
      ])
    ];
  }

  resolve(clientPath: string): string {
    if (!path.isAbsolute(clientPath)) {
      throw new WorkspacePolicyError("PATH_OUTSIDE_ROOT", "Workspace path must be absolute.");
    }

    const normalized = path.resolve(clientPath);
    const matchingRoot = this.#clientRoots.find((root) => isWithin(root, normalized));
    if (!matchingRoot) {
      throw new WorkspacePolicyError(
        "PATH_OUTSIDE_ROOT",
        `Path is outside the configured workspace roots: ${clientPath}`
      );
    }

    const relative = path.relative(matchingRoot, normalized);
    const lexicalHostPath = path.resolve(this.#hostRoot, relative);
    const canonicalHostPath = resolveThroughExistingParent(lexicalHostPath);
    if (!isWithin(this.#canonicalHostRoot, canonicalHostPath)) {
      throw new WorkspacePolicyError(
        "SYMLINK_ESCAPE",
        `Path escapes the canonical workspace root through a symbolic link: ${clientPath}`
      );
    }
    return canonicalHostPath;
  }
}

function resolveThroughExistingParent(candidate: string): string {
  let existing = candidate;
  const missingSegments: string[] = [];

  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      throw new WorkspacePolicyError(
        "PATH_OUTSIDE_ROOT",
        `Could not find an existing parent for workspace path: ${candidate}`
      );
    }
    missingSegments.unshift(path.basename(existing));
    existing = parent;
  }

  return path.join(realpathSync.native(existing), ...missingSegments);
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
