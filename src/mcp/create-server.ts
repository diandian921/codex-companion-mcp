import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import type { CodexBackend } from "../backend/codex-backend.js";
import type { CompanionService } from "../service/companion-service.js";
import type { ClientCapability } from "../auth/token-authenticator.js";
import type { ReadinessGate } from "../backend/readiness-gate.js";
import { classifyError } from "../errors.js";

const SERVER_VERSION = "0.1.0";

export type CompanionMcpServerOptions = {
  backend: CodexBackend;
  publicRoots: string[];
  service?: CompanionService;
  clientId?: string;
  capabilities?: ClientCapability[];
  readiness?: ReadinessGate;
  maxActiveJobs?: number;
};

export function createCompanionMcpServer(options: CompanionMcpServerOptions): McpServer {
  const server = new McpServer({
    name: "codex-companion-mcp",
    version: SERVER_VERSION
  });
  if (options.service) {
    options.service.configureClient(
      options.clientId ?? "local-client",
      options.publicRoots,
      options.maxActiveJobs ?? 1
    );
  }

  server.registerTool(
    "setup",
    {
      description: "Check the host Codex runtime, authentication, backend, and visible workspace roots.",
      inputSchema: {},
      outputSchema: {
        ready: z.boolean(),
        serverVersion: z.string(),
        codexVersion: z.string(),
        authenticated: z.boolean(),
        backend: z.literal("app-server"),
        allowedRoots: z.array(z.string()),
        capabilities: z.array(z.string())
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => {
      const probe = options.readiness ? await options.readiness.probe({ force: true }) : await options.backend.probe();
      const structuredContent = {
        ready: "ready" in probe ? probe.ready : probe.available && probe.authenticated,
        serverVersion: SERVER_VERSION,
        codexVersion: probe.codexVersion,
        authenticated: probe.authenticated,
        backend: probe.backend,
        allowedRoots: [...options.publicRoots],
        capabilities: advertisedCapabilities(options.capabilities)
      };

      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
        structuredContent
      };
    }
  );

  if (options.service) {
    registerJobTools(
      server,
      options.service,
      options.clientId ?? "local-client",
      new Set(options.capabilities ?? ["review", "write", "transfer"]),
      options.readiness
    );
  }

  return server;
}

function advertisedCapabilities(capabilities?: ClientCapability[]): string[] {
  const allowed = new Set(capabilities ?? ["review", "write", "transfer"]);
  return [
    ...(allowed.has("review") ? ["review", "adversarial_review", "stop_gate_acquire"] : []),
    ...(allowed.has("write") ? ["task", "resume"] : []),
    "status",
    "result",
    "artifact",
    "cancel",
    ...(allowed.has("transfer") ? ["transfer"] : [])
  ];
}

function registerJobTools(
  server: McpServer,
  service: CompanionService,
  clientId: string,
  capabilities: Set<ClientCapability>,
  readiness?: ReadinessGate
): void {
  server.registerTool(
    "stop_gate_acquire",
    {
      description: "Atomically acquire or reuse the durable read-only Codex Stop gate for a Claude session turn.",
      inputSchema: {
        cwd: z.string(),
        sessionKey: z.string().regex(/^[a-f0-9]{64}$/),
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        prompt: z.string().min(1).max(50_000)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (input) => handled(async () => {
      requireCapability(capabilities, "review");
      await readiness?.requireReady();
      return service.claimStopGate(clientId, input);
    })
  );

  server.registerTool(
    "review",
    {
      description: "Start a native, read-only Codex review and return a durable job id immediately.",
      inputSchema: {
        cwd: z.string(),
        target: z.discriminatedUnion("type", [
          z.object({ type: z.literal("uncommittedChanges") }),
          z.object({ type: z.literal("baseBranch"), branch: z.string().min(1) }),
          z.object({ type: z.literal("commit"), commit: z.string().min(1) }),
          z.object({ type: z.literal("custom"), instructions: z.string().min(1) })
        ]),
        model: z.string().optional(),
        shared: z.boolean().optional()
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input) => handled(async () => {
      requireCapability(capabilities, "review");
      await readiness?.requireReady();
      return service.submitReview(clientId, {
        cwd: input.cwd,
        target: input.target,
        ...(input.model ? { model: input.model } : {}),
        ...(input.shared === undefined ? {} : { shared: input.shared })
      });
    })
  );

  server.registerTool(
    "status",
    {
      description: "Inspect an owned Codex job without waiting for it to finish.",
      inputSchema: {
        jobId: z.string().uuid(),
        waitMs: z.number().int().min(0).max(30_000).optional(),
        afterSeq: z.number().int().min(0).optional()
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ jobId, waitMs, afterSeq }, extra) => handled(async () => {
      const status = await service.waitStatus(clientId, jobId, {
        ...(waitMs === undefined ? {} : { waitMs }),
        ...(afterSeq === undefined ? {} : { afterSeq })
      });
      if (extra._meta?.progressToken !== undefined) {
        for (const event of status.events) {
          await extra.sendNotification({
            method: "notifications/progress",
            params: {
              progressToken: extra._meta.progressToken,
              progress: event.seq,
              message: `${event.phase}: ${event.summary}`
            }
          });
        }
      }
      return status;
    })
  );

  server.registerTool(
    "task",
    {
      description: "Start a Codex implementation/investigation job. Writes are limited to the configured workspace.",
      inputSchema: {
        cwd: z.string(),
        prompt: z.string().min(1),
        readOnly: z.boolean().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        shared: z.boolean().optional()
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (input) => handled(async () => {
      requireCapability(capabilities, "write");
      await readiness?.requireReady();
      return service.submitTask(clientId, compactTaskInput(input));
    })
  );

  server.registerTool(
    "adversarial_review",
    {
      description: "Start a strict read-only adversarial Codex review with optional focus.",
      inputSchema: { cwd: z.string(), focus: z.string().optional(), model: z.string().optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input) => handled(async () => {
      requireCapability(capabilities, "review");
      await readiness?.requireReady();
      return service.submitAdversarialReview(clientId, {
        cwd: input.cwd,
        ...(input.focus ? { focus: input.focus } : {}),
        ...(input.model ? { model: input.model } : {})
      });
    })
  );

  server.registerTool(
    "resume",
    {
      description: "Continue an owned Codex thread without increasing its original write permissions.",
      inputSchema: {
        jobId: z.string().uuid().optional(),
        threadId: z.string().optional(),
        prompt: z.string().min(1),
        readOnly: z.boolean().optional()
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (input) => handled(async () => {
      requireCapability(capabilities, "write");
      await readiness?.requireReady();
      return service.resume(clientId, {
        prompt: input.prompt,
        ...(input.jobId ? { jobId: input.jobId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly })
      });
    })
  );

  server.registerTool(
    "result",
    {
      description: "Return the durable result of an owned terminal Codex job.",
      inputSchema: { jobId: z.string().uuid() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ jobId }) => handled(() => service.result(clientId, jobId))
  );

  server.registerTool(
    "cancel",
    {
      description: "Cancel an owned queued or running Codex job.",
      inputSchema: { jobId: z.string().uuid() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async ({ jobId }) => handled(() => service.cancel(clientId, jobId))
  );

  server.registerTool(
    "artifact",
    {
      description: "Read a large owned Job result artifact as a bounded base64 chunk.",
      inputSchema: {
        artifactId: z.string().uuid(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(65_536).optional()
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ artifactId, offset, limit }) => handled(() => service.artifact(
      clientId,
      artifactId,
      offset ?? 0,
      limit ?? 65_536
    ))
  );

  server.registerTool(
    "transfer",
    {
      description: "Import a host Claude transcript path or an owner-bound uploaded transcript into Codex.",
      inputSchema: {
        cwd: z.string(),
        sourcePath: z.string().optional(),
        uploadId: z.string().uuid().optional()
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input) => handled(async () => {
      requireCapability(capabilities, "transfer");
      if (input.sourcePath) requireCapability(capabilities, "host_transfer_path");
      await readiness?.requireReady();
      return service.submitTransfer(clientId, {
        cwd: input.cwd,
        ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
        ...(input.uploadId ? { uploadId: input.uploadId } : {})
      });
    })
  );
}

function requireCapability(capabilities: Set<ClientCapability>, required: ClientCapability): true {
  if (!capabilities.has(required)) throw new Error(`Client lacks required capability: ${required}`);
  return true;
}

function response(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>
  };
}

async function handled(fn: () => unknown | Promise<unknown>) {
  try {
    return response(await fn());
  } catch (error) {
    const classified = classifyError(error);
    const value = { error: { code: classified.code, message: classified.message } };
    return {
      ...response(value),
      isError: true
    };
  }
}

function compactTaskInput(input: {
  cwd: string;
  prompt: string;
  readOnly?: boolean | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  shared?: boolean | undefined;
}) {
  return {
    cwd: input.cwd,
    prompt: input.prompt,
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.shared === undefined ? {} : { shared: input.shared })
  };
}
