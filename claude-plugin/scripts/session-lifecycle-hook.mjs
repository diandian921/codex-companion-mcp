import fs from "node:fs";

import { localGatewayUrl } from "./local-gateway-url.mjs";

if (process.argv[2] === "SessionStart") {
  const inContainer = fs.existsSync("/.dockerenv");
  try {
    const healthUrl = localGatewayUrl(
      process.env.CODEX_COMPANION_URL ??
        (inContainer ? "http://host.docker.internal:47831/mcp" : "http://127.0.0.1:47831/mcp"),
      "/healthz"
    );
    const response = await fetch(healthUrl, {
      signal: AbortSignal.timeout(2_000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch {
    process.stderr.write("Codex Companion is unavailable; /codex-mcp commands will not work until the host daemon is running.\n");
  }
}
