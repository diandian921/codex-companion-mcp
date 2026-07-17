import os from "node:os";
import path from "node:path";

import { TokenAuthenticator } from "../auth/token-authenticator.js";
import { AppServerBackend } from "../backend/app-server/app-server-backend.js";
import { JobStore } from "../jobs/job-store.js";
import { createWorkerExecutor } from "../jobs/worker-supervisor.js";
import { terminateStaleWorkers } from "../jobs/stale-worker-recovery.js";
import { createCompanionMcpServer } from "../mcp/create-server.js";
import { WorkspacePolicy } from "../policy/workspace-policy.js";
import { CompanionService } from "../service/companion-service.js";
import { UploadStore } from "../transfer/upload-store.js";
import { createHttpGateway } from "./http-gateway.js";
import { ArtifactStore } from "../artifacts/artifact-store.js";
import { ReadinessGate } from "../backend/readiness-gate.js";
import { DaemonLock } from "./daemon-lock.js";
import { classifyError } from "../errors.js";

export function startDaemon(env: NodeJS.ProcessEnv = process.env) {
  const projectRoot = path.resolve(env.CODEX_COMPANION_PROJECT_ROOT ?? process.cwd());
  const stateRoot = path.resolve(
    env.CODEX_COMPANION_STATE_ROOT ?? path.join(os.homedir(), ".codex-companion")
  );
  const daemonLock = DaemonLock.acquire(stateRoot);
  const hostRoot = path.resolve(env.CODEX_COMPANION_WORKSPACE ?? path.join(os.homedir(), "workspace"));
  const publicRoots = (env.CODEX_COMPANION_PUBLIC_ROOTS ?? `/workspace,${hostRoot}`)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const backend = new AppServerBackend({
    projectRoot,
    probeCwd: hostRoot,
    runtimeCodexHome: path.join(stateRoot, "codex-home"),
    runtimeHome: path.join(stateRoot, "runtime-home")
  });
  const versionMode = env.CODEX_COMPANION_CODEX_VERSION_MODE === "warn" ? "warn" : "strict";
  const readiness = new ReadinessGate(
    backend,
    env.CODEX_COMPANION_SUPPORTED_CODEX_VERSION ?? "0.144.1",
    { mode: versionMode }
  );
  const resultTtlDays = Number(env.CODEX_COMPANION_RESULT_TTL_DAYS ?? 7);
  const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"), {
    resultTtlMs: resultTtlDays * 24 * 60 * 60 * 1_000
  });
  const artifactStore = new ArtifactStore(path.join(stateRoot, "artifacts"));
  for (const jobId of store.expiredResultJobIds()) artifactStore.remove(jobId);
  store.pruneExpiredResults();
  store.pruneExpiredStopGateLeases();
  terminateStaleWorkers(store, "worker-main.js");
  store.reconcileInterrupted();
  const preserveUploadRoots = store.listQueued().flatMap((job) => {
    if (job.tool !== "transfer") return [];
    const cleanupRoot = (job.input as { cleanupRoot?: unknown } | undefined)?.cleanupRoot;
    return typeof cleanupRoot === "string" ? [cleanupRoot] : [];
  });
  const uploadStore = new UploadStore({
    root: path.join(stateRoot, "runtime-home", ".claude", "projects"),
    preserveRoots: preserveUploadRoots
  });
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot, clientRoots: publicRoots }),
    uploadStore,
    artifactStore,
    onExecutionError: (error) => {
      const code = classifyError(error).code;
      if (code === "CODEX_UNAVAILABLE" || code === "CODEX_UNAUTHENTICATED") readiness.invalidate();
    },
    executor: createWorkerExecutor({
      workerEntry: path.join(projectRoot, "dist", "jobs", "worker-main.js"),
      ...(env.CODEX_COMPANION_CANCEL_GRACE_MS ? { killGraceMs: Number(env.CODEX_COMPANION_CANCEL_GRACE_MS) } : {}),
      backend: {
        projectRoot,
        probeCwd: hostRoot,
        hostCodexHome: process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
        runtimeCodexHome: path.join(stateRoot, "codex-home"),
        runtimeHome: path.join(stateRoot, "runtime-home")
      }
    })
  });
  const app = createHttpGateway({
    authenticator: new TokenAuthenticator(() => store.listClients()),
    uploadStore,
    getReadiness: () => readiness.snapshot(),
    createServer: (client) =>
      createCompanionMcpServer({
        backend,
        readiness,
        publicRoots: client.allowedRoots?.length ? client.allowedRoots : publicRoots,
        service,
        clientId: client.clientId,
        capabilities: client.capabilities ?? [],
        maxActiveJobs: client.maxActiveJobs ?? 1,
        ...(env.CODEX_COMPANION_STATUS_MAX_WAIT_MS
          ? { statusMaxWaitMs: Number(env.CODEX_COMPANION_STATUS_MAX_WAIT_MS) }
          : {})
      })
  });
  const host = env.CODEX_COMPANION_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new Error("Codex Companion only supports the audited 127.0.0.1 listener.");
  }
  const port = Number(env.CODEX_COMPANION_PORT ?? 47831);
  const listener = app.listen(port, host, () => {
    service.start();
    console.error(`codex-companion-mcp listening on http://${host}:${port}/mcp`);
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await service.shutdown();
      if (listener.listening) {
        await new Promise<void>((resolve, reject) =>
          listener.close((error?: Error) => error ? reject(error) : resolve())
        );
      }
      store.close();
    } finally {
      daemonLock.release();
    }
  };
  listener.once("error", (error: Error) => {
    console.error(`codex-companion-mcp failed to listen: ${error.message}`);
    process.exitCode = 1;
    void close();
  });
  return { listener, close };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const daemon = startDaemon();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void daemon.close().finally(() => process.exit(0)));
  }
}
