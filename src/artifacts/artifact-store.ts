import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

export type ArtifactDescriptor = {
  artifactId: string;
  size: number;
  sha256: string;
};

export type ArtifactEncoding = "base64" | "utf8";

export type ArtifactChunk = ArtifactDescriptor & {
  offset: number;
  nextOffset: number;
  eof: boolean;
  encoding: ArtifactEncoding;
  data: string;
};

export class ArtifactIntegrityError extends Error {
  readonly code = "ARTIFACT_INTEGRITY";

  constructor(artifactId: string, detail: string) {
    super(`Artifact ${artifactId} failed integrity validation: ${detail}`);
    this.name = "ArtifactIntegrityError";
  }
}

type VerifiedArtifact = ArtifactDescriptor & { mtimeMs: number };

export class ArtifactStore {
  readonly #root: string;
  readonly #verified = new Map<string, VerifiedArtifact>();

  constructor(root: string) {
    this.#root = path.resolve(root);
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    this.#removeTemporaryFiles();
  }

  put(jobId: string, serialized: string): ArtifactDescriptor {
    const data = Buffer.from(serialized, "utf8");
    const descriptor = {
      artifactId: jobId,
      size: data.byteLength,
      sha256: createHash("sha256").update(data).digest("hex")
    };
    const nonce = randomUUID();
    const dataTemporary = path.join(this.#root, `.${jobId}.${nonce}.data.tmp`);
    const metadataTemporary = path.join(this.#root, `.${jobId}.${nonce}.metadata.tmp`);
    try {
      writePrivateFile(dataTemporary, data);
      writePrivateFile(metadataTemporary, Buffer.from(JSON.stringify(descriptor), "utf8"));
      renameSync(dataTemporary, this.#dataPathFor(jobId));
      renameSync(metadataTemporary, this.#metadataPathFor(jobId));
      fsyncDirectory(this.#root);
      const stat = statSync(this.#dataPathFor(jobId));
      this.#verified.set(jobId, { ...descriptor, mtimeMs: stat.mtimeMs });
      return descriptor;
    } catch (error) {
      rmSync(dataTemporary, { force: true });
      rmSync(metadataTemporary, { force: true });
      this.#verified.delete(jobId);
      throw error;
    }
  }

  /**
   * One chunk of the artifact. Offsets and `limit` count bytes in either encoding. A "utf8"
   * chunk holds whole characters only: it stops before a character the byte range would cut
   * in half, so consecutive chunks read from `nextOffset` concatenate to the exact text.
   */
  read(artifactId: string, offset = 0, limit = 65_536, encoding: ArtifactEncoding = "base64"): ArtifactChunk {
    const descriptor = this.#verify(artifactId);
    const file = this.#dataPathFor(artifactId);
    const start = Math.min(Math.max(offset, 0), descriptor.size);
    // A text chunk must be able to hold one whole character (at most four bytes) to advance.
    const wanted = encoding === "utf8" ? Math.max(limit, 4) : limit;
    const length = Math.max(0, Math.min(wanted, descriptor.size - start));
    const buffer = Buffer.alloc(length);
    const handle = openSync(file, "r");
    let bytesRead = 0;
    try {
      if (length > 0) bytesRead = readSync(handle, buffer, 0, length, start);
    } finally {
      closeSync(handle);
    }
    let bytes = buffer.subarray(0, bytesRead);
    let chunkStart = start;
    if (encoding === "utf8") {
      // An offset chosen inside a character: begin at the next whole one and report where.
      let inside = 0;
      while (inside < bytes.byteLength && inside < 3 && (bytes[inside]! & 0xc0) === 0x80) inside += 1;
      bytes = bytes.subarray(inside);
      chunkStart += inside;
      if (start + bytesRead < descriptor.size) bytes = bytes.subarray(0, completeUtf8Length(bytes));
    }
    const nextOffset = chunkStart + bytes.byteLength;
    return {
      ...descriptor,
      offset: chunkStart,
      nextOffset,
      eof: nextOffset >= descriptor.size,
      encoding,
      data: bytes.toString(encoding)
    };
  }

  remove(jobId: string): void {
    rmSync(this.#dataPathFor(jobId), { force: true });
    rmSync(this.#metadataPathFor(jobId), { force: true });
    this.#verified.delete(jobId);
  }

  #verify(artifactId: string): ArtifactDescriptor {
    const descriptor = this.#readDescriptor(artifactId);
    const file = this.#dataPathFor(artifactId);
    const stat = statSync(file);
    if (stat.size !== descriptor.size) {
      throw new ArtifactIntegrityError(artifactId, `expected ${descriptor.size} bytes, found ${stat.size}`);
    }
    const cached = this.#verified.get(artifactId);
    if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.sha256 === descriptor.sha256) {
      return descriptor;
    }
    const actualSha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (actualSha256 !== descriptor.sha256) {
      throw new ArtifactIntegrityError(artifactId, "SHA-256 mismatch");
    }
    this.#verified.set(artifactId, { ...descriptor, mtimeMs: stat.mtimeMs });
    return descriptor;
  }

  #readDescriptor(artifactId: string): ArtifactDescriptor {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(this.#metadataPathFor(artifactId), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
      throw new ArtifactIntegrityError(artifactId, "invalid metadata");
    }
    const candidate = value as Partial<ArtifactDescriptor>;
    if (
      candidate.artifactId !== artifactId ||
      !Number.isSafeInteger(candidate.size) ||
      (candidate.size ?? -1) < 0 ||
      !/^[a-f0-9]{64}$/.test(candidate.sha256 ?? "")
    ) {
      throw new ArtifactIntegrityError(artifactId, "invalid metadata");
    }
    return candidate as ArtifactDescriptor;
  }

  #dataPathFor(id: string): string {
    return path.join(this.#root, `${validateId(id)}.json`);
  }

  #metadataPathFor(id: string): string {
    return path.join(this.#root, `${validateId(id)}.metadata.json`);
  }

  #removeTemporaryFiles(): void {
    for (const entry of readdirSync(this.#root, { withFileTypes: true })) {
      if (entry.isFile() && /^\.[0-9a-f-]{1,64}\.[0-9a-f-]{36}\.(?:data|metadata)\.tmp$/i.test(entry.name)) {
        rmSync(path.join(this.#root, entry.name), { force: true });
      }
    }
  }
}

/** Length of the longest prefix of `bytes` that does not end inside a UTF-8 character. */
function completeUtf8Length(bytes: Buffer): number {
  // Step back over continuation bytes (10xxxxxx) to the lead byte of the last character.
  let lead = bytes.byteLength - 1;
  while (lead >= 0 && bytes.byteLength - lead <= 4 && (bytes[lead]! & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return bytes.byteLength;
  const first = bytes[lead]!;
  const expected = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  return bytes.byteLength - lead < expected ? lead : bytes.byteLength;
}

function validateId(id: string): string {
  if (!/^[0-9a-fA-F-]{1,64}$/.test(id)) throw new Error(`Invalid artifact id: ${id}`);
  return id;
}

function writePrivateFile(file: string, data: Buffer): void {
  const handle = openSync(file, "wx", 0o600);
  try {
    writeFileSync(handle, data);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

function fsyncDirectory(directory: string): void {
  // Windows cannot flush a directory handle (fsync fails with EPERM) and has no equivalent
  // call; the renames above are as durable there as the file system makes them.
  if (process.platform === "win32") return;
  const handle = openSync(directory, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}
