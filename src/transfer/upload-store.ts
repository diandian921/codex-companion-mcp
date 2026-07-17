import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, open, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { CompanionError } from "../errors.js";

export type UploadRecord = {
  uploadId: string;
  ownerClientId: string;
  path: string;
  size: number;
  expiresAt: number;
  cleanupRoot: string;
};

export class UploadStore {
  readonly #root: string;
  readonly #maxBytes: number;
  readonly #maxLineBytes: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #records = new Map<string, UploadRecord>();
  readonly #preserveRoots: Set<string>;

  constructor(options: {
    root: string;
    maxBytes?: number;
    maxLineBytes?: number;
    ttlMs?: number;
    now?: () => number;
    preserveRoots?: string[];
  }) {
    this.#root = path.resolve(options.root);
    this.#maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    this.#maxLineBytes = options.maxLineBytes ?? 1024 * 1024;
    this.#ttlMs = options.ttlMs ?? 5 * 60_000;
    this.#now = options.now ?? Date.now;
    this.#preserveRoots = new Set((options.preserveRoots ?? []).map((value) => path.resolve(value)));
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    this.#removeStartupOrphans();
  }

  async ingest(ownerClientId: string, source: AsyncIterable<Uint8Array | string>): Promise<UploadRecord> {
    await this.sweepExpired();
    const uploadId = randomUUID();
    const temporaryPath = path.join(this.#root, `${uploadId}.tmp`);
    const handle = await open(temporaryPath, "wx", 0o600);
    let size = 0;
    let pending = "";
    const decoder = new StringDecoder("utf8");
    let sessionId: string | undefined;
    try {
      for await (const raw of source) {
        const chunk = typeof raw === "string" ? Buffer.from(raw) : Buffer.from(raw);
        size += chunk.byteLength;
        if (size > this.#maxBytes) throw transferError("Transcript upload is too large.");
        await handle.write(chunk);
        pending += decoder.write(chunk);
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) sessionId = mergeSessionId(sessionId, validateLine(line, this.#maxLineBytes));
        if (Buffer.byteLength(pending) > this.#maxLineBytes) throw transferError("JSONL line is too large.");
      }
      pending += decoder.end();
      if (pending.trim()) sessionId = mergeSessionId(sessionId, validateLine(pending, this.#maxLineBytes));
      if (size === 0) throw transferError("Transcript upload is empty.");
      if (!sessionId || !/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) {
        throw transferError("Transcript has no valid Claude sessionId.");
      }
      await handle.close();
      const cleanupRoot = path.join(this.#root, uploadId);
      const filePath = path.join(cleanupRoot, `${sessionId}.jsonl`);
      await mkdir(cleanupRoot, { mode: 0o700 });
      await rename(temporaryPath, filePath);
      const record = {
        uploadId,
        ownerClientId,
        path: filePath,
        size,
        expiresAt: this.#now() + this.#ttlMs,
        cleanupRoot
      };
      this.#records.set(uploadId, record);
      return record;
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  take(ownerClientId: string, uploadId: string): UploadRecord {
    const record = this.#records.get(uploadId);
    if (!record) throw transferError(`Unknown upload: ${uploadId}`);
    if (record.ownerClientId !== ownerClientId) {
      throw new CompanionError("FORBIDDEN", "Upload does not belong to this client.");
    }
    if (record.expiresAt <= this.#now()) {
      this.#records.delete(uploadId);
      void rm(record.cleanupRoot, { recursive: true, force: true }).catch(() => undefined);
      throw transferError("Upload has expired.");
    }
    this.#records.delete(uploadId);
    return record;
  }

  async sweepExpired(): Promise<number> {
    const expired = [...this.#records.values()].filter((record) => record.expiresAt <= this.#now());
    for (const record of expired) {
      this.#records.delete(record.uploadId);
      await rm(record.cleanupRoot, { recursive: true, force: true });
    }
    return expired.length;
  }

  #removeStartupOrphans(): void {
    for (const entry of readdirSync(this.#root, { withFileTypes: true })) {
      if (
        (entry.isDirectory() && /^[0-9a-f-]{36}$/i.test(entry.name)) ||
        (entry.isFile() && /^[0-9a-f-]{36}\.tmp$/i.test(entry.name))
      ) {
        const candidate = path.resolve(this.#root, entry.name);
        if (!this.#preserveRoots.has(candidate)) {
          rmSync(candidate, { recursive: true, force: true });
        }
      }
    }
  }
}

function validateLine(line: string, maxLineBytes: number): string | undefined {
  if (!line.trim()) return undefined;
  if (Buffer.byteLength(line) > maxLineBytes) throw transferError("JSONL line is too large.");
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return typeof value.sessionId === "string" ? value.sessionId : undefined;
  } catch {
    throw transferError("Invalid JSONL transcript.");
  }
}

function mergeSessionId(current: string | undefined, next: string | undefined): string | undefined {
  if (!next) return current;
  if (current && current !== next) throw transferError("Transcript contains conflicting sessionId values.");
  return next;
}

function transferError(message: string): CompanionError {
  return new CompanionError("TRANSFER_INVALID", message);
}
