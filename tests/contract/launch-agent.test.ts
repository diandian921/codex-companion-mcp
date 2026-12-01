import assert from "node:assert/strict";
import test from "node:test";

import { renderLaunchAgent } from "../../src/deploy/launch-agent.js";

test("LaunchAgent persists every daemon runtime and policy setting", () => {
  const plist = renderLaunchAgent({
    label: "com.local.codex-companion-mcp",
    nodeBin: "/opt/node/bin/node",
    projectRoot: "/Users/me/workspace/codex-companion-mcp",
    stateRoot: "/Users/me/.codex-companion",
    workspaceRoot: "/Users/me/workspace",
    publicRoots: ["/workspace", "/Users/me/workspace"],
    hostCodexHome: "/Users/me/.codex",
    port: 47831,
    resultTtlMs: 3 * 24 * 60 * 60 * 1_000,
    cancelGraceMs: 4_000,
    statusMaxWaitMs: 180_000,
    retentionIntervalMs: 30_000,
    supportedCodexVersion: "0.144.1,0.145.0",
    versionMode: "warn",
    path: "/opt/node/bin:/usr/bin:/bin",
    proxyEnv: { HTTPS_PROXY: "http://user:p&ss@proxy.invalid:3128", no_proxy: "localhost,127.0.0.1" }
  });
  assert.match(plist, /\/opt\/node\/bin\/node/);
  assert.match(plist, /127\.0\.0\.1/);
  assert.match(plist, /47831/);
  assert.match(plist, /daemon\.err\.log/);
  for (const [key, value] of [
    ["CODEX_COMPANION_PUBLIC_ROOTS", "/workspace,/Users/me/workspace"],
    ["CODEX_HOME", "/Users/me/.codex"],
    ["CODEX_COMPANION_RESULT_TTL_DAYS", "3"],
    ["CODEX_COMPANION_CANCEL_GRACE_MS", "4000"],
    ["CODEX_COMPANION_STATUS_MAX_WAIT_MS", "180000"],
    ["CODEX_COMPANION_RETENTION_INTERVAL_MS", "30000"],
    ["CODEX_COMPANION_SUPPORTED_CODEX_VERSION", "0.144.1,0.145.0"],
    ["CODEX_COMPANION_CODEX_VERSION_MODE", "warn"],
    // launchd does not inherit the installing shell's environment, so the proxy the daemon's
    // workers need has to be written out as well.
    ["HTTPS_PROXY", "http://user:p&amp;ss@proxy\\.invalid:3128"],
    ["no_proxy", "localhost,127\\.0\\.0\\.1"]
  ]) {
    assert.match(plist, new RegExp(`<key>${key}</key><string>${value}</string>`));
  }
  assert.doesNotMatch(plist, /0\.0\.0\.0/);
});
