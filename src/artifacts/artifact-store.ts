import { closeSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export type ArtifactDescriptor = {
  artifactId: string;
  size: number;
};

export type ArtifactChunk = {
  artifactId: string;
  offset: number;
  nextOffset: number;
  size: number;
  eof: boolean;
  data: string;
};

export class ArtifactStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = path.resolve(root);
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
  }

  put(jobId: string, serialized: string): ArtifactDescriptor {
    const data = Buffer.from(serialized, "utf8");
    writeFileSync(this.#pathFor(jobId), data, { mode: 0o600 });
    return { artifactId: jobId, size: data.byteLength };
  }

  read(artifactId: string, offset = 0, limit = 65_536): ArtifactChunk {
    const file = this.#pathFor(artifactId);
    const size = statSync(file).size;
    const start = Math.min(Math.max(offset, 0), size);
    const length = Math.max(0, Math.min(limit, size - start));
    const buffer = Buffer.alloc(length);
    const handle = openSync(file, "r");
    let bytesRead = 0;
    try {
      if (length > 0) bytesRead = readSync(handle, buffer, 0, length, start);
    } finally {
      closeSync(handle);
    }
    const nextOffset = start + bytesRead;
    return {
      artifactId,
      offset: start,
      nextOffset,
      size,
      eof: nextOffset >= size,
      data: buffer.subarray(0, bytesRead).toString("base64")
    };
  }

  remove(jobId: string): void {
    rmSync(this.#pathFor(jobId), { force: true });
  }

  #pathFor(id: string): string {
    if (!/^[0-9a-fA-F-]{1,64}$/.test(id)) throw new Error(`Invalid artifact id: ${id}`);
    return path.join(this.#root, `${id}.json`);
  }
}
