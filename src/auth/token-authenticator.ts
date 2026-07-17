import { createHash, timingSafeEqual } from "node:crypto";

export type ClientCapability = "review" | "write" | "transfer" | "host_transfer_path";
export type ClientTokenRecord = {
  clientId: string;
  tokenHash: string;
  pendingTokenHash?: string;
  enabled: boolean;
  capabilities?: ClientCapability[];
  allowedRoots?: string[];
  maxActiveJobs?: number;
};

export type ClientRecordSource = ClientTokenRecord[] | (() => ClientTokenRecord[]);

export class TokenAuthenticator {
  readonly #source: () => ClientTokenRecord[];

  // Accepts either a static list (tests) or a provider that returns the current
  // records on every call. The daemon passes a live provider so that a `token
  // revoke`/`rotate` takes effect on the next request without a restart.
  constructor(records: ClientRecordSource) {
    this.#source = typeof records === "function" ? records : () => records;
  }

  authenticate(authorization: string | undefined): ClientTokenRecord | undefined {
    const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,})$/);
    if (!match?.[1]) return undefined;
    const candidate = Buffer.from(hashToken(match[1]), "hex");
    for (const record of this.#source()) {
      const authenticated = [record.tokenHash, record.pendingTokenHash].some((hash) => {
        if (!hash) return false;
        const expected = Buffer.from(hash, "hex");
        return expected.length === candidate.length && timingSafeEqual(expected, candidate);
      });
      if (record.enabled && authenticated) {
        return record;
      }
    }
    return undefined;
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
