import { createHash, timingSafeEqual } from "node:crypto";

// What a client token may allow. `skills` lets the client load the skills this server offers
// over MCP; a client that gets them from the Claude plugin does not need it.
export const CLIENT_CAPABILITIES = ["review", "write", "transfer", "host_transfer_path", "skills"] as const;
export type ClientCapability = (typeof CLIENT_CAPABILITIES)[number];

/** The capabilities named in a comma-separated list, as an operator gives them on a command line. */
export function parseCapabilities(list: string): ClientCapability[] {
  const names = list.split(",").filter(Boolean);
  const known: readonly string[] = CLIENT_CAPABILITIES;
  if (names.some((name) => !known.includes(name))) throw new Error("Invalid capability.");
  return names as ClientCapability[];
}
// An MCP server is named the way Codex names a config.toml table, and the name becomes part of
// a `-c mcp_servers.<name>.enabled=true` argument, which Windows passes through a shell.
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The MCP server names in a comma-separated list, as an operator gives them on a command line. */
export function parseMcpServers(list: string): string[] {
  const names = [...new Set(list.split(",").map((name) => name.trim()).filter(Boolean))];
  const invalid = names.find((name) => !MCP_SERVER_NAME.test(name));
  if (invalid !== undefined) {
    throw new Error(`Invalid MCP server name: ${JSON.stringify(invalid)}. Use letters, digits, _ and -.`);
  }
  return names;
}

// How far a client is trusted. A `sandboxed` client, such as one in a container, reaches the
// workspace through the roots it was given and gets a Codex that shares nothing with the host
// but its sign-in. A `local` client is the host user's own: it names host directories as
// they are and gets the host's Codex, configuration included.
export const CLIENT_PROFILES = ["sandboxed", "local"] as const;
export type ClientProfile = (typeof CLIENT_PROFILES)[number];

/** The profile named on a command line. */
export function parseProfile(name: string): ClientProfile {
  const known: readonly string[] = CLIENT_PROFILES;
  if (!known.includes(name)) throw new Error("Invalid profile.");
  return name as ClientProfile;
}

export type ClientTokenRecord = {
  clientId: string;
  tokenHash: string;
  pendingTokenHash?: string;
  enabled: boolean;
  capabilities?: ClientCapability[];
  allowedRoots?: string[];
  maxActiveJobs?: number;
  // Absent on records written before profiles existed: those clients are sandboxed.
  profile?: ClientProfile;
  // The MCP servers of the isolated Codex home that this client's write jobs switch on. Only a
  // sandboxed client has any: a local client's Codex already loads the host's own.
  mcpServers?: string[];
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
