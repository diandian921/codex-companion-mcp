import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  hashToken,
  type ClientCapability,
  type ClientProfile,
  type ClientTokenRecord
} from "../auth/token-authenticator.js";
import { JobStore } from "../jobs/job-store.js";

export type ClientTokenOptions = {
  clientId: string;
  stateRoot?: string;
  tokenFile?: string;
  capabilities?: ClientCapability[];
  allowedRoots?: string[];
  maxActiveJobs?: number;
  profile?: ClientProfile;
  // The isolated home's MCP servers that the client's write jobs switch on. Creating or
  // rotating a token without them leaves the client none; repairing one keeps what it had.
  mcpServers?: string[];
  // The host directory shared with sandboxed clients. A local client's token may not be
  // written inside it.
  workspaceRoot?: string;
};

type ResolvedClientTokenOptions = {
  clientId: string;
  stateRoot: string;
  tokenFile: string;
  capabilities: ClientCapability[];
  allowedRoots: string[];
  maxActiveJobs: number;
  profile: ClientProfile;
  mcpServers: string[];
};

export function generateClientToken(options: ClientTokenOptions): { clientId: string; tokenFile: string } {
  const resolved = resolveClientTokenOptions(options);
  const { clientId, stateRoot, tokenFile, capabilities, allowedRoots, maxActiveJobs, profile, mcpServers } = resolved;
  prepareTokenDirectories(resolved);
  const token = randomBytes(32).toString("base64url");
  const stagedTokenFile = stageTokenWrite(tokenFile, `${token}\n`);
  let store: JobStore | undefined;
  let previous: ClientTokenRecord | undefined;
  let tokenFileCommitted = false;
  try {
    store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
    previous = store.listClients().find((record) => record.clientId === clientId);
    previous = reconcilePendingRotation(store, previous, tokenFile);
    requireSameProfile(previous, profile);
    const next = {
      clientId,
      tokenHash: hashToken(token),
      enabled: true,
      capabilities,
      allowedRoots,
      maxActiveJobs,
      profile,
      mcpServers
    };
    // During a rotation both hashes are accepted. If the process stops after either durable
    // step, the token currently present on disk still authenticates. A revoked token is not
    // carried along: enabling the client again must not make it valid, even for a moment.
    store.upsertClient(previous?.enabled
      ? { ...next, tokenHash: previous.tokenHash, pendingTokenHash: next.tokenHash }
      : next);
    commitStagedToken(stagedTokenFile, tokenFile);
    tokenFileCommitted = true;
    store.upsertClient(next);
    return { clientId, tokenFile };
  } catch (error) {
    // Before the rename, restoring the database preserves the old token. After the rename,
    // leave the pending hash in place: rolling it back would make the new on-disk token invalid.
    if (store && !tokenFileCommitted) {
      try {
        if (previous) store.upsertClient(previous);
        else store.deleteClient(clientId);
      } catch {
        // Preserve the failure that made rotation abort; the pending state is recoverable.
      }
    }
    throw error;
  } finally {
    store?.close();
    rmSync(stagedTokenFile, { force: true });
  }
}

/**
 * Make an install-managed token usable without rotating a token that is already valid.
 * This repairs stale files, missing/revoked database records and a crash-pending rotation.
 * With `keepRevoked`, a revoked client is left revoked instead: nothing is issued, and only an
 * explicit `token rotate` enables it again.
 */
export function ensureClientToken(
  options: ClientTokenOptions,
  { keepRevoked = false }: { keepRevoked?: boolean } = {}
): { clientId: string; tokenFile: string; rotated: boolean; revoked?: true } {
  let resolved = resolveClientTokenOptions(options);
  prepareTokenDirectories(resolved);
  const store = new JobStore(path.join(resolved.stateRoot, "jobs.sqlite3"));
  let usable = false;
  try {
    let record = store.listClients().find((candidate) => candidate.clientId === resolved.clientId);
    record = reconcilePendingRotation(store, record, resolved.tokenFile);
    // `install` repairs its clients with no say about their MCP servers; what the operator
    // granted them stays, whether the token is kept or written again.
    if (options.mcpServers === undefined && record?.mcpServers?.length) {
      resolved = { ...resolved, mcpServers: record.mcpServers };
    }
    if (keepRevoked && record && !record.enabled) {
      return { clientId: resolved.clientId, tokenFile: resolved.tokenFile, rotated: false, revoked: true };
    }
    const fileHash = readTokenHash(resolved.tokenFile);
    requireSameProfile(record, resolved.profile);
    usable = Boolean(record?.enabled && fileHash && record.tokenHash === fileHash);
    if (usable && record) {
      const desired = {
        ...record,
        capabilities: resolved.capabilities,
        allowedRoots: resolved.allowedRoots,
        maxActiveJobs: resolved.maxActiveJobs,
        profile: resolved.profile,
        mcpServers: resolved.mcpServers,
        enabled: true
      };
      if (!samePolicy(record, desired)) store.upsertClient(desired);
    }
  } finally {
    store.close();
  }
  if (usable) return { clientId: resolved.clientId, tokenFile: resolved.tokenFile, rotated: false };
  return { ...generateClientToken(resolved), rotated: true };
}

function resolveClientTokenOptions(options: ClientTokenOptions): ResolvedClientTokenOptions {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.clientId)) throw new Error("Invalid client id.");
  const stateRoot = path.resolve(options.stateRoot ?? path.join(os.homedir(), ".codex-companion"));
  const tokenFile = path.resolve(
    options.tokenFile ?? path.join(os.homedir(), ".config", "codex-companion", "token")
  );
  const capabilities = options.capabilities ?? ["review", "write", "transfer"];
  const profile = options.profile ?? "sandboxed";
  // A local client is not limited to roots unless it is given some.
  const allowedRoots = [...new Set(options.allowedRoots ?? (profile === "local" ? [] : ["/workspace"]))];
  const maxActiveJobs = options.maxActiveJobs ?? 1;
  if (profile !== "local" && allowedRoots.length === 0) throw new Error("At least one allowed root is required.");
  const mcpServers = [...new Set(options.mcpServers ?? [])];
  // A local client's Codex is the host's own and already loads every MCP server configured
  // there; a list would suggest a limit that does not exist.
  if (profile === "local" && mcpServers.length > 0) {
    throw new Error("A local client already uses the host's own MCP servers; --mcp-servers is for sandboxed clients.");
  }
  // The token of a local client opens every host directory. Kept inside the workspace, it
  // could be read by the sandboxed clients that the workspace is shared with.
  if (profile === "local" && options.workspaceRoot && isInside(options.workspaceRoot, tokenFile)) {
    throw new Error("The token of a local client must be kept outside the shared workspace.");
  }
  if (allowedRoots.some((root) => !path.isAbsolute(root))) {
    throw new Error("Allowed roots must be absolute paths.");
  }
  if (!Number.isInteger(maxActiveJobs) || maxActiveJobs < 1 || maxActiveJobs > 2) {
    throw new Error("maxActiveJobs must be 1 or 2.");
  }
  return { clientId: options.clientId, stateRoot, tokenFile, capabilities, allowedRoots, maxActiveJobs, profile, mcpServers };
}

/**
 * A client keeps the profile it was created with while it is enabled. While a token is being
 * rotated both the old and the new token are accepted, so a changed profile would already
 * apply to the old one; and a rotation that leaves the profile out would quietly change it.
 * Revoked, it keeps the profile too: the client id still owns its jobs, results and artifacts,
 * which a client of another profile must not inherit.
 */
function requireSameProfile(record: ClientTokenRecord | undefined, profile: ClientProfile): void {
  const current = record?.profile ?? "sandboxed";
  if (record && current !== profile) {
    throw new Error(
      `Client ${record.clientId} has profile ${current}; a client's profile cannot change. ` +
        `Pass --profile=${current}, or create a client with a new id${record.enabled ? " and revoke this one" : ""}.`
    );
  }
}

/** Whether `file` is, or once written will be, inside `directory`, links resolved. */
function isInside(directory: string, file: string): boolean {
  const real = (target: string): string => {
    try {
      return realpathSync.native(target);
    } catch {
      const parent = path.dirname(target);
      return parent === target ? target : path.join(real(parent), path.basename(target));
    }
  };
  const relative = path.relative(real(path.resolve(directory)), real(path.resolve(file)));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function prepareTokenDirectories(options: ResolvedClientTokenOptions): void {
  mkdirSync(options.stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(options.tokenFile), { recursive: true, mode: 0o700 });
}

export function revokeClientToken(options: { clientId: string; stateRoot?: string }): boolean {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.clientId)) throw new Error("Invalid client id.");
  const stateRoot = path.resolve(options.stateRoot ?? path.join(os.homedir(), ".codex-companion"));
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  try {
    return store.revokeClient(options.clientId);
  } finally {
    store.close();
  }
}

function stageTokenWrite(file: string, content: string): string {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  return temporary;
}

function commitStagedToken(temporary: string, file: string): void {
  renameSync(temporary, file);
}

function reconcilePendingRotation(
  store: JobStore,
  record: ClientTokenRecord | undefined,
  tokenFile: string
) {
  if (!record?.pendingTokenHash) return record;
  let fileHash: string | undefined;
  try {
    fileHash = hashToken(readFileSync(tokenFile, "utf8").trim());
  } catch {
    // A missing/unreadable token file means the last rename did not durably complete.
  }
  const { pendingTokenHash, ...stableRecord } = record;
  const reconciled = {
    ...stableRecord,
    tokenHash: fileHash === pendingTokenHash ? pendingTokenHash : record.tokenHash
  };
  store.upsertClient(reconciled);
  return reconciled;
}

function readTokenHash(tokenFile: string): string | undefined {
  try {
    const token = readFileSync(tokenFile, "utf8").trim();
    return token ? hashToken(token) : undefined;
  } catch {
    return undefined;
  }
}

function samePolicy(
  left: ClientTokenRecord,
  right: ClientTokenRecord
): boolean {
  return left.enabled === right.enabled &&
    left.maxActiveJobs === right.maxActiveJobs &&
    JSON.stringify(left.capabilities ?? []) === JSON.stringify(right.capabilities ?? []) &&
    JSON.stringify(left.allowedRoots ?? []) === JSON.stringify(right.allowedRoots ?? []) &&
    JSON.stringify(left.mcpServers ?? []) === JSON.stringify(right.mcpServers ?? []);
}
