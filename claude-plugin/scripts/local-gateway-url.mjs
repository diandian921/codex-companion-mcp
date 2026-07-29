const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "host.docker.internal"]);
const ALLOWED_ENDPOINTS = new Set(["/mcp", "/uploads", "/healthz"]);

export function localGatewayUrl(raw, endpoint = "/mcp") {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("CODEX_COMPANION_URL must be a valid local gateway URL.");
  }
  if (
    parsed.protocol !== "http:" ||
    !ALLOWED_HOSTS.has(parsed.hostname) ||
    parsed.pathname !== "/mcp" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "CODEX_COMPANION_URL must be http://127.0.0.1[:port]/mcp, " +
      "http://localhost[:port]/mcp, or http://host.docker.internal[:port]/mcp."
    );
  }
  if (!ALLOWED_ENDPOINTS.has(endpoint)) {
    throw new Error(`Unsupported Codex Companion gateway endpoint: ${endpoint}`);
  }
  parsed.pathname = endpoint;
  return parsed;
}
