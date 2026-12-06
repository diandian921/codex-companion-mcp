import { createHmac } from "node:crypto";
import path from "node:path";

import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

import { TokenAuthenticator, type ClientProfile } from "../auth/token-authenticator.js";
import { AppServerBackend } from "../backend/app-server/app-server-backend.js";
import { JobStore } from "../jobs/job-store.js";
import { createWorkerExecutor, createWorkerProbe } from "../jobs/worker-supervisor.js";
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
import { ensureClientToken } from "./client-tokens.js";

/**
 * Start the daemon. With an idle exit configured, it closes itself once it has had no request
 * and no queued or running job for that long, and then calls `onIdleExit`.
 */
export function startDaemon(env: NodeJS.ProcessEnv = process.env, options: { onIdleExit?: (closedCleanly: boolean) => void } = {}) {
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
      runtimeHome: path.join(stateRoot, "runtime-home"),
      sharedSkillRoots: config.sharedSkillRoots
    });
    // Whether Codex is ready is found out in a worker: doing so starts Codex synchronously.
    const workerEntry = path.join(projectRoot, "dist", "jobs", "worker-main.js");
    const workerBackend = {
      projectRoot,
      probeCwd: hostRoot,
      hostCodexHome: config.hostCodexHome,
      runtimeCodexHome: path.join(stateRoot, "codex-home"),
      runtimeHome: path.join(stateRoot, "runtime-home"),
      sharedSkillRoots: config.sharedSkillRoots
    };
    const probes = createWorkerProbe({ workerEntry, backend: workerBackend, env });
    cleanupOnFailure.push(() => probes.close());
    const readiness = new ReadinessGate(
      { probe: () => probes.probe() },
      config.supportedCodexVersion,
      { mode: config.versionMode }
    );
    // The host user's own client, for a daemon started on demand. It is issued here, under the
    // daemon's lock, so that sessions starting the daemon at the same time cannot replace each
    // other's token; one that is already valid is kept.
    // One the user revoked stays revoked until they rotate it themselves.
    if (config.localTokenFile) {
      const local = ensureClientToken({
        clientId: "local",
        stateRoot,
        tokenFile: config.localTokenFile,
        profile: "local",
        capabilities: ["review", "write", "transfer", "host_transfer_path"],
        allowedRoots: [],
        maxActiveJobs: 2,
        workspaceRoot: hostRoot
      }, { keepRevoked: true });
      if (local.revoked) console.error("codex-companion-mcp: the host user's client local is revoked; no token is issued for it");
    }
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
      readinessFor: (home) => readinessFor(home === "host" ? "local" : "sandboxed"),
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
      executor: createWorkerExecutor({ workerEntry, killGraceMs: config.cancelGraceMs, backend: workerBackend })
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
          { probe: () => probes.probe("host") },
          config.supportedCodexVersion,
          { mode: config.versionMode }
        ))
      : readiness;
    const app = createHttpGateway({
      authenticator: new TokenAuthenticator(() => store.listClients()),
      uploadStore,
      getReadiness: () => readiness.snapshot(),
      // A daemon that issues the host user's token proves it holds it: an HMAC of the caller's
      // nonce keyed with the token's hash, which the caller can compute from its token file.
      // A revoked token still proves it, so that the plugin can say it was revoked instead of
      // taking the daemon for a program that took its port.
      ...(config.localTokenFile
        ? {
            proveIdentity: (nonce: string) => {
              const local = store.listClients().find((record) => record.clientId === "local");
              return local ? createHmac("sha256", local.tokenHash).update(nonce).digest("hex") : undefined;
            }
          }
        : {}),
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
          ...(profile === "sandboxed" && client.mcpServers?.length ? { mcpServers: client.mcpServers } : {}),
          statusMaxWaitMs: config.statusMaxWaitMs,
          ...(catalog ? { skills: catalog } : {})
        });
      }
    });
    const { host, port } = config;
    // Requests still open, a long wait for a job included, and when the last one began or ended.
    // A health check is not work: it neither keeps the daemon nor counts as activity.
    let openRequests = 0;
    let lastActivity = Date.now();
    app.on("request", (req, res) => {
      if (req.url?.startsWith("/healthz")) return;
      openRequests += 1;
      lastActivity = Date.now();
      res.once("close", () => {
        openRequests -= 1;
        lastActivity = Date.now();
      });
    });
    const listener = app.listen(port, host, () => {
      service.start();
      console.error(`codex-companion-mcp listening on http://${host}:${port}/mcp`);
    });
    cleanupOnFailure.push(() => listener.close());
    retention.start();
    // Ownership of the live resources now belongs to close(); failure cleanup must no longer run.
    cleanupOnFailure.length = 0;
    let idleTimer: NodeJS.Timeout | undefined;
    if (config.idleExitMs !== undefined) {
      const idleExitMs = config.idleExitMs;
      idleTimer = setInterval(() => {
        let busy: boolean;
        try {
          // A queued or running job keeps the daemon: exiting would end it.
          busy = openRequests > 0 || store.listQueued().length > 0 || store.listRunning().length > 0;
        } catch (error) {
          // Not knowing whether there is work is no reason to stop, nor to crash.
          console.error(`codex-companion-mcp idle check failed: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (busy) lastActivity = Date.now();
        else if (Date.now() - lastActivity >= idleExitMs) {
          console.error(`codex-companion-mcp idle for ${idleExitMs} ms; exiting`);
          void close().then(() => true, (error: unknown) => {
            console.error(`codex-companion-mcp cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
            return false;
          }).then((closedCleanly) => options.onIdleExit?.(closedCleanly));
        }
      }, Math.max(50, Math.min(30_000, Math.floor(idleExitMs / 4))));
      idleTimer.unref();
    }
    // Closing is one operation: asking again, as a signal during an idle exit does, waits for it.
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= closeOnce());
    const closeOnce = async () => {
      if (idleTimer) clearInterval(idleTimer);
      const failures: unknown[] = [];
      try {
        try {
          probes.close();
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
  const daemon = startDaemon(process.env, { onIdleExit: (closedCleanly) => process.exit(closedCleanly ? 0 : 1) });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void daemon.close().then(() => process.exit(0), () => process.exit(1)));
  }
}
