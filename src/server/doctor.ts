import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { AppServerBackend } from "../backend/app-server/app-server-backend.js";
import { JobStore } from "../jobs/job-store.js";
import { ReadinessGate } from "../backend/readiness-gate.js";

export async function doctor(env: NodeJS.ProcessEnv = process.env) {
  const projectRoot = path.resolve(env.CODEX_COMPANION_PROJECT_ROOT ?? process.cwd());
  const stateRoot = path.resolve(env.CODEX_COMPANION_STATE_ROOT ?? path.join(os.homedir(), ".codex-companion"));
  const workspace = path.resolve(env.CODEX_COMPANION_WORKSPACE ?? path.join(os.homedir(), "workspace"));
  const backend = new AppServerBackend({
    projectRoot,
    probeCwd: workspace,
    runtimeCodexHome: path.join(stateRoot, "codex-home"),
    runtimeHome: path.join(stateRoot, "runtime-home")
  });
  const probe = await new ReadinessGate(
    backend,
    env.CODEX_COMPANION_SUPPORTED_CODEX_VERSION ?? "0.144.1"
  ).probe();
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"));
  const clients = store.listClients().filter((client) => client.enabled).length;
  store.close();
  return {
    ready: probe.ready && clients > 0 && existsSync(path.join(projectRoot, "dist/server/main.js")),
    backend: probe,
    clients,
    projectRoot,
    stateRoot,
    workspace,
    buildPresent: existsSync(path.join(projectRoot, "dist/server/main.js"))
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  doctor().then((result) => {
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
