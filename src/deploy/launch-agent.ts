import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";

import type { CompatibilityMode } from "../backend/readiness-gate.js";

export type LaunchAgentOptions = {
  label: string;
  nodeBin: string;
  projectRoot: string;
  stateRoot: string;
  workspaceRoot: string;
  publicRoots: string[];
  hostCodexHome: string;
  sharedSkillRoots?: string[];
  port: number;
  resultTtlMs: number;
  cancelGraceMs: number;
  statusMaxWaitMs: number;
  retentionIntervalMs: number;
  supportedCodexVersion: string;
  versionMode: CompatibilityMode;
  path: string;
  // Proxy settings of the installing shell, by variable name. launchd starts the daemon with
  // none of that shell's environment, so they are persisted with the rest of its settings.
  proxyEnv: Record<string, string>;
};

export function renderLaunchAgent(options: LaunchAgentOptions): string {
  const resultTtlDays = options.resultTtlMs / (24 * 60 * 60 * 1_000);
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
    <key>CODEX_COMPANION_PUBLIC_ROOTS</key><string>${xml(options.publicRoots.join(","))}</string>
    <key>CODEX_HOME</key><string>${xml(options.hostCodexHome)}</string>${options.sharedSkillRoots?.length
      ? `\n    <key>CODEX_COMPANION_SHARED_SKILLS</key><string>${xml(options.sharedSkillRoots.join(","))}</string>`
      : ""}
    <key>CODEX_COMPANION_PORT</key><string>${options.port}</string>
    <key>CODEX_COMPANION_HOST</key><string>127.0.0.1</string>
    <key>CODEX_COMPANION_RESULT_TTL_DAYS</key><string>${resultTtlDays}</string>
    <key>CODEX_COMPANION_CANCEL_GRACE_MS</key><string>${options.cancelGraceMs}</string>
    <key>CODEX_COMPANION_STATUS_MAX_WAIT_MS</key><string>${options.statusMaxWaitMs}</string>
    <key>CODEX_COMPANION_RETENTION_INTERVAL_MS</key><string>${options.retentionIntervalMs}</string>
    <key>CODEX_COMPANION_SUPPORTED_CODEX_VERSION</key><string>${xml(options.supportedCodexVersion)}</string>
    <key>CODEX_COMPANION_CODEX_VERSION_MODE</key><string>${options.versionMode}</string>${Object.entries(options.proxyEnv)
      .map(([name, value]) => `\n    <key>${xml(name)}</key><string>${xml(value)}</string>`)
      .join("")}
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

/**
 * Put `content` at `file` with `mode`, replacing what is there. A file's mode is set when it is
 * created, so the content goes into a new file beside it, created with `mode`, which then takes
 * the old file's place: a LaunchAgent that holds proxy credentials is never readable by others,
 * not even while it is being written over a readable one.
 */
export function writeLaunchAgent(file: string, content: string, mode: number): void {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, { mode, flag: "wx" });
    // The process umask may have taken bits off a wider mode.
    chmodSync(temporary, mode);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
