import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { hashToken } from "../auth/token-authenticator.js";
import type { ClientCapability } from "../auth/token-authenticator.js";
import { JobStore } from "../jobs/job-store.js";

export function generateClientToken(options: {
  clientId: string;
  stateRoot?: string;
  tokenFile?: string;
  capabilities?: ClientCapability[];
  allowedRoots?: string[];
  maxActiveJobs?: number;
}): { clientId: string; tokenFile: string } {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.clientId)) throw new Error("Invalid client id.");
  const stateRoot = path.resolve(options.stateRoot ?? path.join(os.homedir(), ".codex-companion"));
  const tokenFile = path.resolve(
    options.tokenFile ?? path.join(os.homedir(), ".config", "codex-companion", "token")
  );
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("base64url");
  const capabilities = options.capabilities ?? ["review", "write", "transfer"];
  const allowedRoots = options.allowedRoots ?? ["/workspace"];
  const maxActiveJobs = options.maxActiveJobs ?? 1;
  if (allowedRoots.length === 0) throw new Error("At least one allowed root is required.");
  if (!Number.isInteger(maxActiveJobs) || maxActiveJobs < 1 || maxActiveJobs > 2) {
    throw new Error("maxActiveJobs must be 1 or 2.");
  }
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  store.upsertClient({
    clientId: options.clientId,
    tokenHash: hashToken(token),
    enabled: true,
    capabilities,
    allowedRoots,
    maxActiveJobs
  });
  store.close();
  atomicWrite(tokenFile, `${token}\n`);
  return { clientId: options.clientId, tokenFile };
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

function atomicWrite(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

if (import.meta.url === `file://${process.argv[1]}`) {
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
