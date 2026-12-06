import { existsSync } from "node:fs";
import path from "node:path";

import { AppServerBackend } from "../backend/app-server/app-server-backend.js";
import type { CodexBackend } from "../backend/codex-backend.js";
import { JobStore } from "../jobs/job-store.js";
import { ReadinessGate } from "../backend/readiness-gate.js";
import { parseDaemonConfig } from "./config.js";

export async function doctor(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: { backend?: CodexBackend; buildPresent?: boolean } = {}
) {
  const config = parseDaemonConfig(env);
  const { projectRoot, stateRoot, hostRoot: workspace } = config;
  const backend = dependencies.backend ?? new AppServerBackend({
    projectRoot,
    probeCwd: workspace,
    env,
    hostCodexHome: config.hostCodexHome,
    runtimeCodexHome: path.join(stateRoot, "codex-home"),
    runtimeHome: path.join(stateRoot, "runtime-home"),
    sharedSkillRoots: config.sharedSkillRoots
  });
  const probe = await new ReadinessGate(
    backend,
    config.supportedCodexVersion,
    { mode: config.versionMode }
  ).probe();
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  let clients: number;
  try {
    clients = store.listClients().filter((client) => client.enabled).length;
  } finally {
    store.close();
  }
  const buildPresent = dependencies.buildPresent ?? existsSync(path.join(projectRoot, "dist/server/main.js"));
  return {
    ready: probe.ready && clients > 0 && buildPresent,
    backend: probe,
    clients,
    projectRoot,
    stateRoot,
    workspace,
    buildPresent
  };
}
