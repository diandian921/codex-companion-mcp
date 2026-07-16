import { createHash, timingSafeEqual } from "node:crypto";

export type ClientCapability = "review" | "write" | "transfer" | "host_transfer_path";
export type ClientTokenRecord = {
  clientId: string;
  tokenHash: string;
  enabled: boolean;
  capabilities?: ClientCapability[];
  allowedRoots?: string[];
  maxActiveJobs?: number;
};

export class TokenAuthenticator {
  readonly #records: ClientTokenRecord[];

  constructor(records: ClientTokenRecord[]) {
    this.#records = records;
  }

  authenticate(authorization: string | undefined): ClientTokenRecord | undefined {
    const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,})$/);
    if (!match?.[1]) return undefined;
    const candidate = Buffer.from(hashToken(match[1]), "hex");
    for (const record of this.#records) {
      const expected = Buffer.from(record.tokenHash, "hex");
      if (record.enabled && expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
        return record;
      }
    }
    return undefined;
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
