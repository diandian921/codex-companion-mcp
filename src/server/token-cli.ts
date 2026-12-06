// Runs client-tokens as a program. The library has no effect on import; this file is what
// `node` starts, and it re-exports the library for the code that imported it from here.
import { parseCapabilities, parseMcpServers, parseProfile } from "../auth/token-authenticator.js";
import { generateClientToken } from "./client-tokens.js";
import { parseDaemonConfig } from "./config.js";
import { isMainModule } from "./main-module.js";
export * from "./client-tokens.js";

if (isMainModule(import.meta.url)) {
  const clientId = process.argv[2];
  if (!clientId) {
    throw new Error("Usage: token-cli <client-id> [token-file] [--roots=a,b] [--capabilities=review,write,transfer,skills] [--max-active=1] [--profile=sandboxed|local] [--mcp-servers=a,b]");
  }
  const tokenFileArg = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : undefined;
  const flagArgs = process.argv.slice(tokenFileArg ? 4 : 3);
  const flags = new Map(flagArgs.map((value) => {
    const [key, raw = ""] = value.split("=", 2);
    return [key, raw];
  }));
  const capabilityList = flags.get("--capabilities");
  const capabilities = capabilityList === undefined ? undefined : parseCapabilities(capabilityList);
  const result = generateClientToken({
    clientId,
    ...(tokenFileArg ? { tokenFile: tokenFileArg } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(flags.get("--roots") ? { allowedRoots: flags.get("--roots")!.split(",").filter(Boolean) } : {}),
    ...(flags.get("--max-active") ? { maxActiveJobs: Number(flags.get("--max-active")) } : {}),
    ...(flags.get("--profile") === "local" ? { workspaceRoot: parseDaemonConfig().hostRoot } : {}),
    ...(flags.get("--profile") ? { profile: parseProfile(flags.get("--profile")!) } : {}),
    ...(flags.has("--mcp-servers") ? { mcpServers: parseMcpServers(flags.get("--mcp-servers")!) } : {})
  });
  console.log(`Created token for ${result.clientId} at ${result.tokenFile}`);
}
