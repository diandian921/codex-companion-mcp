import path from "node:path";

import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

import { TokenAuthenticator, type ClientProfile } from "../auth/token-authenticator.js";
import { AppServerBackend } from "../backend/app-server/app-server-backend.js";
import { JobStore } from "../jobs/job-store.js";
import { createWorkerExecutor } from "../jobs/worker-supervisor.js";
import { terminateStaleWorkers } from "../jobs/stale-worker-recovery.js";
import { createCompanionMcpServer } from "../mcp/create-server.js";
import { WorkspacePolicy } from "../policy/workspace-policy.js";
import { CompanionService } from "../service/companion-service.js";
import { UploadStore } from "../transfer/upload-store.js";
import { createHttpGateway, logLine } from "./http-gateway.js";
import { ArtifactStore } from "../artifacts/artifact-store.js";
import { ReadinessGate } from "../backend/readiness-gate.js";
import { DaemonLock } from "./daemon-lock.js";
import { classifyError } from "../errors.js";
import { RetentionCoordinator } from "./retention-coordinator.js";
import { parseDaemonConfig } from "./config.js";
import { isMainModule } from "./main-module.js";

export function startDaemon(env: NodeJS.ProcessEnv = process.env) {
  const config = parseDaemonConfig(env);
  const { projectRoot, stateRoot, hostRoot, publicRoots } = config;
  const daemonLock = DaemonLock.acquire(stateRoot);
  const cleanupOnFailure: Array<() => void> = [() => daemonLock.release()];
  try {
    const backend = new AppServerBackend({
      projectRoot,
      probeCwd: hostRoot,
      env,
      hostCodexHome: config.hostCodexHome,
      runtimeCodexHome: path.join(stateRoot, "codex-home"),
      runtimeHome: path.join(stateRoot, "runtime-home")
    });
    const readiness = new ReadinessGate(
      backend,
      config.supportedCodexVersion,
      { mode: config.versionMode }
    );
    const store = new JobStore(path.join(stateRoot, "jobs.sqlite3"), {
      resultTtlMs: config.resultTtlMs
    });
    cleanupOnFailure.push(() => store.close());
    const artifactStore = new ArtifactStore(path.join(stateRoot, "artifacts"));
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
    const retention = new RetentionCoordinator({
      store,
      artifactStore,
      uploadStore,
      intervalMs: config.retentionIntervalMs,
      onError: (error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Retention maintenance failed: ${message}`);
      }
    });
    const service = new CompanionService({
      backend,
      store,
      policy: new WorkspacePolicy({ hostRoot, clientRoots: publicRoots }),
      uploadStore,
      artifactStore,
      onExecutionError: (error) => {
        const code = classifyError(error).code;
        if (code === "CODEX_UNAVAILABLE" || code === "CODEX_UNAUTHENTICATED") {
          readiness.invalidate();
          hostReadiness?.invalidate();
        }
      },
      executor: createWorkerExecutor({
        workerEntry: path.join(projectRoot, "dist", "jobs", "worker-main.js"),
        killGraceMs: config.cancelGraceMs,
        backend: {
          projectRoot,
          probeCwd: hostRoot,
          hostCodexHome: config.hostCodexHome,
          runtimeCodexHome: path.join(stateRoot, "codex-home"),
          runtimeHome: path.join(stateRoot, "runtime-home")
        }
      })
    });
    // The skills this daemon offers over MCP: all of them or, if one is not valid, none. Without
    // them it still serves its tools.
    const skills = loadSkills(path.join(projectRoot, "skills"), { strict: true }).catch((error: unknown) => {
      console.error(`Skills are not offered: ${logLine(error)}`);
      return undefined;
    });
    // Whether Codex is usable is a question about one Codex home. The host's own is only
    // looked at once a local client asks: a daemon serving sandboxed clients alone never
    // starts Codex with the host's configuration.
    let hostReadiness: ReadinessGate | undefined;
    const readinessFor = (profile: ClientProfile) => profile === "local"
      ? (hostReadiness ??= new ReadinessGate(
          { probe: () => backend.probe({ codexHome: "host" }) },
          config.supportedCodexVersion,
          { mode: config.versionMode }
        ))
      : readiness;
    const app = createHttpGateway({
      authenticator: new TokenAuthenticator(() => store.listClients()),
      uploadStore,
      getReadiness: () => readiness.snapshot(),
      createServer: async (client) => {
        const catalog = await skills;
        const profile = client.profile ?? "sandboxed";
        return createCompanionMcpServer({
          backend,
          readiness: readinessFor(profile),
          publicRoots: profile === "local"
            ? client.allowedRoots ?? []
            : client.allowedRoots?.length ? client.allowedRoots : publicRoots,
          profile,
          service,
          clientId: client.clientId,
          capabilities: client.capabilities ?? [],
          maxActiveJobs: client.maxActiveJobs ?? 1,
          statusMaxWaitMs: config.statusMaxWaitMs,
          ...(catalog ? { skills: catalog } : {})
        });
      }
    });
    const { host, port } = config;
    const listener = app.listen(port, host, () => {
      service.start();
      console.error(`codex-companion-mcp listening on http://${host}:${port}/mcp`);
    });
    cleanupOnFailure.push(() => listener.close());
    retention.start();
    // Ownership of the live resources now belongs to close(); failure cleanup must no longer run.
    cleanupOnFailure.length = 0;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      const failures: unknown[] = [];
      try {
        try {
          await retention.stop();
        } catch (error) {
          failures.push(error);
        }
        try {
          await service.shutdown(Math.max(5_000, config.cancelGraceMs + 2_000));
        } catch (error) {
          failures.push(error);
        }
        if (listener.listening) {
          try {
            await new Promise<void>((resolve, reject) =>
              listener.close((error?: Error) => error ? reject(error) : resolve())
            );
          } catch (error) {
            failures.push(error);
          }
        }
        try {
          store.close();
        } catch (error) {
          failures.push(error);
        }
      } finally {
        daemonLock.release();
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "Failed to close all Codex Companion daemon resources.");
      }
    };
    listener.once("error", (error: Error) => {
      console.error(`codex-companion-mcp failed to listen: ${error.message}`);
      process.exitCode = 1;
      void close().catch((closeError) => {
        const message = closeError instanceof Error ? closeError.message : String(closeError);
        console.error(`codex-companion-mcp cleanup failed: ${message}`);
      });
    });
    return { listener, close };
  } catch (error) {
    for (const cleanup of cleanupOnFailure.reverse()) {
      try {
        cleanup();
      } catch {
        // Preserve the initialization error; the remaining resources must still be released.
      }
    }
    throw error;
  }
}

if (isMainModule(import.meta.url)) {
  const daemon = startDaemon();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void daemon.close().finally(() => process.exit(0)));
  }
}
