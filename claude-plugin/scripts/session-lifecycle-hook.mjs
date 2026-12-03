import { gatewaySetup } from "./gateway-client.mjs";
import { localGatewayUrl } from "./local-gateway-url.mjs";

// The plugin's own daemon starts on first use, so its not running yet is nothing to report.
if (process.argv[2] === "SessionStart" && !ownDaemon()) {
  try {
    const healthUrl = localGatewayUrl(gatewaySetup().url.href, "/healthz");
    const response = await fetch(healthUrl, {
      signal: AbortSignal.timeout(2_000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch {
    process.stderr.write("Codex Companion is unavailable; /codex-mcp commands will not work until the host daemon is running.\n");
  }
}

function ownDaemon() {
  try {
    return gatewaySetup().ownDaemon;
  } catch {
    // An invalid gateway URL is reported below, as before.
    return false;
  }
}
