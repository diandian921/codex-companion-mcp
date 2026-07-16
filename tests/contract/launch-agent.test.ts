import assert from "node:assert/strict";
import test from "node:test";

import { renderLaunchAgent } from "../../src/deploy/launch-agent.js";

test("LaunchAgent pins runtime paths, loopback host, logs, and workspace", () => {
  const plist = renderLaunchAgent({
    label: "com.local.codex-companion-mcp",
    nodeBin: "/opt/node/bin/node",
    projectRoot: "/Users/me/workspace/codex-companion-mcp",
    stateRoot: "/Users/me/.codex-companion",
    workspaceRoot: "/Users/me/workspace",
    port: 47831,
    path: "/opt/node/bin:/usr/bin:/bin"
  });
  assert.match(plist, /\/opt\/node\/bin\/node/);
  assert.match(plist, /127\.0\.0\.1/);
  assert.match(plist, /47831/);
  assert.match(plist, /daemon\.err\.log/);
  assert.doesNotMatch(plist, /0\.0\.0\.0/);
});
