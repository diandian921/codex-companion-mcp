import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  hashToken,
  type ClientCapability,
  type ClientTokenRecord
} from "../auth/token-authenticator.js";
import { JobStore } from "../jobs/job-store.js";
import { isMainModule } from "./main-module.js";

export type ClientTokenOptions = {
  clientId: string;
  stateRoot?: string;
  tokenFile?: string;
  capabilities?: ClientCapability[];
  allowedRoots?: string[];
  maxActiveJobs?: number;
};

type ResolvedClientTokenOptions = {
  clientId: string;
  stateRoot: string;
  tokenFile: string;
  capabilities: ClientCapability[];
  allowedRoots: string[];
  maxActiveJobs: number;
};

export function generateClientToken(options: ClientTokenOptions): { clientId: string; tokenFile: string } {
  const resolved = resolveClientTokenOptions(options);
  const { clientId, stateRoot, tokenFile, capabilities, allowedRoots, maxActiveJobs } = resolved;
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
    const next = {
      clientId,
      tokenHash: hashToken(token),
      enabled: true,
      capabilities,
      allowedRoots,
      maxActiveJobs
    };
    // During a rotation both hashes are accepted. If the process stops after either durable
    // step, the token currently present on disk still authenticates.
    store.upsertClient(previous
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
 */
export function ensureClientToken(
  options: ClientTokenOptions
): { clientId: string; tokenFile: string; rotated: boolean } {
  const resolved = resolveClientTokenOptions(options);
  prepareTokenDirectories(resolved);
  const store = new JobStore(path.join(resolved.stateRoot, "jobs.sqlite3"));
  let usable = false;
  try {
    let record = store.listClients().find((candidate) => candidate.clientId === resolved.clientId);
    record = reconcilePendingRotation(store, record, resolved.tokenFile);
    const fileHash = readTokenHash(resolved.tokenFile);
    usable = Boolean(record?.enabled && fileHash && record.tokenHash === fileHash);
    if (usable && record) {
      const desired = {
        ...record,
        capabilities: resolved.capabilities,
        allowedRoots: resolved.allowedRoots,
        maxActiveJobs: resolved.maxActiveJobs,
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
  const allowedRoots = [...new Set(options.allowedRoots ?? ["/workspace"])];
  const maxActiveJobs = options.maxActiveJobs ?? 1;
  if (allowedRoots.length === 0) throw new Error("At least one allowed root is required.");
  if (allowedRoots.some((root) => !path.isAbsolute(root))) {
    throw new Error("Allowed roots must be absolute paths.");
  }
  if (!Number.isInteger(maxActiveJobs) || maxActiveJobs < 1 || maxActiveJobs > 2) {
    throw new Error("maxActiveJobs must be 1 or 2.");
  }
  return { clientId: options.clientId, stateRoot, tokenFile, capabilities, allowedRoots, maxActiveJobs };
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
    JSON.stringify(left.allowedRoots ?? []) === JSON.stringify(right.allowedRoots ?? []);
}

if (isMainModule(import.meta.url)) {
  const clientId = process.argv[2];
  if (!clientId) {
    throw new Error("Usage: token-cli <client-id> [token-file] [--roots=a,b] [--capabilities=review,write,transfer] [--max-active=1]");
  }
  const tokenFileArg = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : undefined;
  const flagArgs = process.argv.slice(tokenFileArg ? 4 : 3);
  const flags = new Map(flagArgs.map((value) => {
    const [key, raw = ""] = value.split("=", 2);
    return [key, raw];
  }));
  const capabilities = flags.get("--capabilities")?.split(",").filter(Boolean) as ClientCapability[] | undefined;
  if (capabilities?.some((value) => !["review", "write", "transfer", "host_transfer_path"].includes(value))) {
    throw new Error("Invalid capability.");
  }
  const result = generateClientToken({
    clientId,
    ...(tokenFileArg ? { tokenFile: tokenFileArg } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(flags.get("--roots") ? { allowedRoots: flags.get("--roots")!.split(",").filter(Boolean) } : {}),
    ...(flags.get("--max-active") ? { maxActiveJobs: Number(flags.get("--max-active")) } : {})
  });
  console.log(`Created token for ${result.clientId} at ${result.tokenFile}`);
}
