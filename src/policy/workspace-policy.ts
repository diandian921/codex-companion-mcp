import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";

export class WorkspacePolicyError extends Error {
  readonly code: "PATH_OUTSIDE_ROOT" | "SYMLINK_ESCAPE";

  constructor(code: "PATH_OUTSIDE_ROOT" | "SYMLINK_ESCAPE", message: string) {
    super(message);
    this.name = "WorkspacePolicyError";
    this.code = code;
  }
}

/** Where the path a client names is on the host, and how to name that place back to it. */
export interface PathPolicy {
  resolve(clientPath: string): string;
  locate(clientPath: string): { hostPath: string; clientPath: string };
}

/**
 * The policy for a client that works on the host itself: the path it names is the host path.
 * There is no root to stay inside here; a client limited to some directories is checked
 * against them by its owner.
 */
export class HostPathPolicy implements PathPolicy {
  resolve(clientPath: string): string {
    return this.locate(clientPath).hostPath;
  }

  locate(clientPath: string): { hostPath: string; clientPath: string } {
    if (!path.isAbsolute(clientPath)) {
      throw new WorkspacePolicyError("PATH_OUTSIDE_ROOT", "Workspace path must be absolute.");
    }
    const hostPath = resolveThroughExistingParent(path.resolve(clientPath), clientPath);
    return { hostPath, clientPath: hostPath };
  }
}

export type WorkspacePolicyOptions = {
  hostRoot: string;
  clientRoots: string[];
};

export class WorkspacePolicy implements PathPolicy {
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
    return this.locate(clientPath).hostPath;
  }

  /**
   * One look at where `clientPath` is: `hostPath` is the canonical host location to act on,
   * and `clientPath` is that same location written under the root the client addressed it by.
   * Return the latter to clients: one that reaches the workspace through an alias must not be
   * handed the host directory behind it.
   */
  locate(clientPath: string): { hostPath: string; clientPath: string } {
    const { root, hostPath } = this.#match(clientPath);
    return { hostPath, clientPath: path.join(root, path.relative(this.#canonicalHostRoot, hostPath)) };
  }

  #match(clientPath: string): { root: string; hostPath: string } {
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
    const canonicalHostPath = resolveThroughExistingParent(lexicalHostPath, clientPath);
    if (!isWithin(this.#canonicalHostRoot, canonicalHostPath)) {
      throw new WorkspacePolicyError(
        "SYMLINK_ESCAPE",
        `Path escapes the canonical workspace root through a symbolic link: ${clientPath}`
      );
    }
    return { root: matchingRoot, hostPath: canonicalHostPath };
  }
}

function resolveThroughExistingParent(candidate: string, clientPath: string): string {
  let existing = candidate;
  const missingSegments: string[] = [];

  while (!existsSync(existing)) {
    // A link whose target does not exist looks like a path that is merely not created yet, but
    // a write to it follows the link and creates the target wherever the link points.
    if (isSymbolicLink(existing)) {
      throw new WorkspacePolicyError(
        "SYMLINK_ESCAPE",
        `Path goes through a symbolic link whose target does not exist: ${clientPath}`
      );
    }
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

function isSymbolicLink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `candidate` is `root` or below it; both are absolute and normalised. */
export function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
