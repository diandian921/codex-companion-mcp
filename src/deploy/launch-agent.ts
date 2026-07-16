export type LaunchAgentOptions = {
  label: string;
  nodeBin: string;
  projectRoot: string;
  stateRoot: string;
  workspaceRoot: string;
  port: number;
  path: string;
};

export function renderLaunchAgent(options: LaunchAgentOptions): string {
  const server = `${options.projectRoot}/dist/server/main.js`;
  const out = `${options.stateRoot}/logs/daemon.out.log`;
  const error = `${options.stateRoot}/logs/daemon.err.log`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(options.label)}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(options.nodeBin)}</string><string>${xml(server)}</string></array>
  <key>WorkingDirectory</key><string>${xml(options.projectRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(options.path)}</string>
    <key>CODEX_COMPANION_PROJECT_ROOT</key><string>${xml(options.projectRoot)}</string>
    <key>CODEX_COMPANION_STATE_ROOT</key><string>${xml(options.stateRoot)}</string>
    <key>CODEX_COMPANION_WORKSPACE</key><string>${xml(options.workspaceRoot)}</string>
    <key>CODEX_COMPANION_PORT</key><string>${options.port}</string>
    <key>CODEX_COMPANION_HOST</key><string>127.0.0.1</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(out)}</string>
  <key>StandardErrorPath</key><string>${xml(error)}</string>
</dict>
</plist>
`;
}

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
