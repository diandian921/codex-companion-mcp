import { readFileSync } from "node:fs";

import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type ClientCapabilities
} from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import * as z from "zod/v4";

import type { CodexBackend } from "../backend/codex-backend.js";
import type { CompanionService } from "../service/companion-service.js";
import type { JobEvent, JobRecord } from "../jobs/job-store.js";
import { CLIENT_PROFILES, type ClientCapability, type ClientProfile } from "../auth/token-authenticator.js";
import type { ReadinessGate } from "../backend/readiness-gate.js";
import { classifyError, CompanionError } from "../errors.js";
import type { CompanionErrorCode } from "../errors.js";
import { toJobResultView, toJobStatusView } from "../service/job-view.js";
import { TASKS_EXTENSION, toJobTask } from "./job-tasks.js";

const SERVER_VERSION = readServerVersion();

function readServerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export type CompanionMcpServerOptions = {
  backend: CodexBackend;
  publicRoots: string[];
  service?: CompanionService;
  clientId?: string;
  capabilities?: ClientCapability[];
  // Absent: sandboxed. For a local client `publicRoots` are host directories, and none
  // means any host directory.
  profile?: ClientProfile;
  readiness?: ReadinessGate;
  maxActiveJobs?: number;
  // The isolated home's MCP servers this client's write jobs switch on.
  mcpServers?: string[];
  // Skills to offer over MCP. They are attached only for a client whose capabilities include
  // `skills`.
  skills?: SkillCatalog;
  // Interval for request-liveness heartbeats sent during a silent `status` long-poll.
  // Must be smaller than the MCP client's inactivity timeout. Defaults to 3s.
  statusHeartbeatMs?: number;
  // Longest a single `status` call blocks waiting for a job to finish when the caller supplies a
  // progressToken (kept alive by heartbeats). A bare status(jobId) blocks for this whole window,
  // so one call usually covers a whole job instead of a tight poll loop. Defaults to 120s.
  statusMaxWaitMs?: number;
};

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
const MAX_STATUS_EVENTS = 200;
// A text chunk is JSON text carried inside a JSON result, so escaping can double its length.
// 16 KiB keeps the whole tool result under the 50,000 characters above which Claude Code
// writes a result to a file instead of handing it to the model.
const DEFAULT_TEXT_CHUNK_BYTES = 16_384;

// Shared output shapes so clients can validate structured results (SDK skips validation on
// isError responses, so the coded-error path is unaffected).
const jobStatusEnum = z.enum(["queued", "running", "completed", "failed", "cancelled", "interrupted"]);
const jobToolEnum = z.enum(["review", "adversarial_review", "task", "resume", "transfer"]);
const jobStatusShape = {
  jobId: z.string(),
  tool: jobToolEnum,
  status: jobStatusEnum,
  shared: z.boolean(),
  resultAvailable: z.boolean(),
  threadId: z.string().optional(),
  turnId: z.string().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional()
};
const jobStatusObject = z.object(jobStatusShape);
const jobResultShape = {
  ...jobStatusShape,
  result: z.unknown().optional(),
  partialResult: z.string().optional()
};
// What a tool that starts a job can end with. The call itself answers with the job's status;
// a client that follows the job as a task receives the job's result under the same tool call.
const jobResultObject = z.object(jobResultShape);
const jobEventObject = z.object({
  jobId: z.string(),
  seq: z.number(),
  phase: z.string(),
  summary: z.string(),
  createdAt: z.string()
});

// Sent to the client at connection time. Clients that load tools on demand decide from this
// text whether to look for them, so what the server is for comes first; Claude Code reads at
// most 4,096 characters.
const SERVER_INSTRUCTIONS = [
  "Delegates coding work to the OpenAI Codex CLI on the host: code review (`review`, " +
    "`adversarial_review`), investigation and implementation tasks (`task`), and follow-ups on " +
    "an earlier Codex thread (`resume`). " +
    "Use these tools when the user asks for Codex, for a second opinion, or for an independent review.",
  "Every job tool returns a `jobId` at once. Call `status` with that id and a `waitMs` to wait " +
    "for the job; while it is still running, call it again with `afterSeq` set to the `nextSeq` " +
    "it returned. Once the job is " +
    "terminal, call `result` for the answer; `status` never contains it. `cancel` stops a job, " +
    "and `recent_jobs` finds a lost id. If a job tool hands back the finished result itself (a " +
    "client that follows jobs as tasks does this), that result is the answer and nothing is left " +
    "to fetch.",
  "Paths such as `cwd` are absolute and must lie inside the roots that `setup` reports; when it " +
    "reports none, any host directory may be used. Reviews never modify files; `task` may write " +
    "in the repository it works in unless `readOnly` is true.",
  "A large result comes back as an artifact reference: read it with `artifact` using encoding " +
    "\"utf8\", or save it into the workspace with `export_result`."
].join("\n\n");

export function createCompanionMcpServer(options: CompanionMcpServerOptions): McpServer {
  const server = new McpServer(
    { name: "codex-companion-mcp", version: SERVER_VERSION },
    {
      instructions: SERVER_INSTRUCTIONS,
      // Jobs can be followed as tasks; there are none without a service to run them.
      ...(options.service ? { capabilities: { extensions: { [TASKS_EXTENSION]: {} } } } : {})
    }
  );
  if (options.skills && options.capabilities?.includes("skills")) options.skills.attach(server);
  if (options.service) {
    options.service.configureClient(
      options.clientId ?? "local-client",
      options.publicRoots,
      options.maxActiveJobs ?? 1,
      options.profile ?? "sandboxed",
      options.mcpServers ?? []
    );
  }

  server.registerTool(
    "setup",
    {
      description:
        "Check the host Codex runtime, authentication, backend, and visible workspace roots. With " +
        "profile `local`, paths are host paths and an empty allowedRoots means any directory.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        ready: z.boolean(),
        serverVersion: z.string(),
        codexVersion: z.string(),
        authenticated: z.boolean(),
        compatibilityWarning: z.string().optional(),
        backend: z.literal("app-server"),
        allowedRoots: z.array(z.string()),
        profile: z.enum(CLIENT_PROFILES),
        capabilities: z.array(z.string()),
        mcpServers: z.array(z.string()).optional()
      }),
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
        ...("compatibilityWarning" in probe && probe.compatibilityWarning
          ? { compatibilityWarning: probe.compatibilityWarning }
          : {}),
        backend: probe.backend,
        allowedRoots: [...options.publicRoots],
        profile: options.profile ?? "sandboxed",
        capabilities: advertisedCapabilities(options.capabilities),
        ...(options.mcpServers?.length ? { mcpServers: [...options.mcpServers] } : {})
      };

      return response(structuredContent);
    }
  );

  if (options.service) {
    registerJobTools(
      server,
      options.service,
      options.clientId ?? "local-client",
      new Set(options.capabilities ?? ["review", "write", "transfer"]),
      options.readiness,
      options.statusHeartbeatMs ?? 3_000,
      options.statusMaxWaitMs ?? 120_000
    );
  }

  return server;
}

function advertisedCapabilities(capabilities?: ClientCapability[]): string[] {
  const allowed = new Set(capabilities ?? ["review", "write", "transfer"]);
  return [
    ...(allowed.has("review") ? ["review", "adversarial_review", "stop_gate_acquire"] : []),
    ...(allowed.has("write") ? ["task", "resume", "export_result"] : []),
    "status",
    "result",
    "artifact",
    "cancel",
    "recent_jobs",
    ...(allowed.has("transfer") ? ["transfer"] : [])
  ];
}

function registerJobTools(
  server: McpServer,
  service: CompanionService,
  clientId: string,
  capabilities: Set<ClientCapability>,
  readiness?: ReadinessGate,
  statusHeartbeatMs = 3_000,
  statusMaxWaitMs = 120_000
): void {
  const progressOf = (job: JobRecord) => {
    const event = service.latestEvent(clientId, job.jobId);
    return event && { message: `${event.phase}: ${event.summary}`.slice(0, 200), at: event.createdAt };
  };
  const taskOf = (job: JobRecord) => toJobTask(job, {
    progress: progressOf(job),
    retentionMs: service.resultRetentionMs,
    // What the `result` tool answers for the job, including its error answer once the result
    // has expired. A run that failed is that answer marked as an error.
    outcome: () => {
      try {
        return {
          ...response(toJobResultView(service.result(clientId, job.jobId))),
          ...(job.status === "failed" ? { isError: true } : {})
        };
      } catch (error) {
        return failure(error);
      }
    }
  });
  // The answer of a tool that starts a job: the job's status, and, for a request that declares
  // it can follow a task, the job as that task. Such a client polls `tasks/get` and hands the
  // model the outcome, where any other client is told to call `status` and `result`.
  const started = async (ctx: EnvelopeContext, submit: () => JobRecord | Promise<JobRecord>) => {
    let job: JobRecord;
    try {
      job = await submit();
    } catch (error) {
      return failure(error);
    }
    const answer = response(toJobStatusView(job));
    // What this very request declared. Only a request of the 2026-07-28 revision has an
    // envelope; capabilities a client stated once for a whole connection do not count.
    const declared = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
    const followsTasks = declared?.extensions?.[TASKS_EXTENSION] !== undefined;
    return followsTasks ? { ...answer, resultType: "task" as const, ...taskOf(job) } : answer;
  };
  // A task id is the job id and no credential: to anyone but the job's owner it does not exist.
  const hidden: readonly CompanionErrorCode[] = ["JOB_NOT_FOUND", "FORBIDDEN"];
  const ownedJob = (taskId: string): JobRecord => {
    try {
      return service.status(clientId, taskId);
    } catch (error) {
      if (!hidden.includes(classifyError(error).code)) throw error;
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown task.");
    }
  };
  const taskParams = z.looseObject({ taskId: z.string() });
  server.server.setRequestHandler("tasks/get", { params: taskParams, result: z.looseObject({}) }, async ({ taskId }) =>
    taskOf(ownedJob(taskId))
  );
  server.server.setRequestHandler("tasks/cancel", { params: taskParams, result: z.looseObject({}) }, async ({ taskId }) => {
    // Cancelling is a request about a task still under way. One that has ended keeps its
    // status, also where the job layer would let an interrupted job be marked cancelled.
    const { status } = ownedJob(taskId);
    if (status === "queued" || status === "running") await service.cancel(clientId, taskId);
    return {};
  });

  server.registerTool(
    "stop_gate_acquire",
    {
      description: "Atomically acquire or reuse the durable read-only Codex Stop gate for a Claude session turn.",
      inputSchema: z.object({
        cwd: z.string(),
        sessionKey: z.string().regex(/^[a-f0-9]{64}$/),
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        prompt: z.string().min(1).max(50_000)
      }),
      outputSchema: z.object({ job: jobStatusObject, reused: z.boolean() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (input) => handled(async () => {
      requireCapability(capabilities, "review");
      await readiness?.requireReady();
      const claimed = service.claimStopGate(clientId, input);
      return { job: toJobStatusView(claimed.job), reused: claimed.reused };
    })
  );

  server.registerTool(
    "review",
    {
      description:
        "Start a native, read-only Codex review; returns a durable jobId immediately. To deliver " +
        "the result yourself with no further user action, call `status` once with this jobId — it " +
        "blocks and streams progress until the review finishes. When status is terminal and " +
        "resultAvailable is true, call `result` with the same jobId and report that body. Do not " +
        "poll repeatedly or claim that status contains the result.",
      inputSchema: z.object({
        cwd: z.string(),
        target: z.discriminatedUnion("type", [
          z.object({ type: z.literal("uncommittedChanges") }),
          z.object({ type: z.literal("baseBranch"), branch: z.string().min(1) }),
          z.object({ type: z.literal("commit"), commit: z.string().min(1) }),
          z.object({ type: z.literal("custom"), instructions: z.string().min(1) })
        ]),
        model: z.string().optional(),
        shared: z.boolean().optional()
      }),
      outputSchema: jobResultObject,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input, ctx) => started(ctx, async () => {
      requireCapability(capabilities, "review");
      await readiness?.requireReady("review");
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
      description:
        "Wait for an owned Codex job and return lifecycle state only, never the result body. With a " +
        "progress-capable client this call " +
        "BLOCKS until the job finishes or the wait window elapses (default ~2 min), streaming progress " +
        "meanwhile — so call it ONCE after starting a job; do not poll it in a tight " +
        "loop. It only returns early while still running if the wait window elapsed; call again then. " +
        "When it returns a terminal state with resultAvailable true, call `result` with the same jobId. " +
        "Pass waitMs:0 for a single non-blocking check.",
      inputSchema: z.object({
        jobId: z.string().uuid(),
        waitMs: z.number().int().min(0).max(600_000).optional(),
        afterSeq: z.number().int().min(0).optional()
      }),
      outputSchema: z.object({ job: jobStatusObject, events: z.array(jobEventObject), nextSeq: z.number() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ jobId, waitMs, afterSeq }, ctx) => handled(async () => {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      let progress = 0;
      const notify = (message: string) =>
        ctx.mcpReq.notify({
          method: "notifications/progress",
          params: { progressToken: progressToken!, progress: ++progress, message }
        });

      // Blocking mode: with a progressToken we wait until the job is terminal or the window elapses,
      // streaming JobEvents (and liveness heartbeats during silence) as progress on the same
      // response. We do NOT return early merely because events exist — that is what forced callers
      // into a poll loop. A bare status(jobId) blocks for the full statusMaxWaitMs window; waitMs:0
      // opts back into a single non-blocking check.
      const requestedWait = waitMs ?? statusMaxWaitMs;
      const cap = Math.min(Math.max(requestedWait, 0), statusMaxWaitMs);
      if (progressToken !== undefined && cap > 0) {
        const deadline = Date.now() + cap;
        let seq = Math.max(afterSeq ?? 0, 0);
        const collected: JobEvent[] = [];
        while (true) {
          const remaining = deadline - Date.now();
          const slice = await service.waitStatus(clientId, jobId, {
            waitMs: Math.max(0, Math.min(statusHeartbeatMs, remaining)),
            afterSeq: seq
          });
          for (const event of slice.events) {
            collected.push(event);
            if (collected.length > MAX_STATUS_EVENTS) collected.shift();
            await notify(`${event.phase}: ${event.summary}`);
          }
          seq = slice.nextSeq;
          if (TERMINAL_STATUSES.has(slice.job.status) || Date.now() >= deadline) {
            return { job: toJobStatusView(slice.job), events: collected, nextSeq: seq };
          }
          if (slice.events.length === 0) await notify(`waiting: ${slice.job.status}`);
        }
      }

      const status = await service.waitStatus(clientId, jobId, {
        ...(waitMs === undefined ? {} : { waitMs }),
        ...(afterSeq === undefined ? {} : { afterSeq })
      });
      if (progressToken !== undefined) {
        for (const event of status.events) await notify(`${event.phase}: ${event.summary}`);
      }
      return { ...status, job: toJobStatusView(status.job) };
    })
  );

  server.registerTool(
    "task",
    {
      description:
        "Start a Codex implementation/investigation job (writes limited to the repository it works in); " +
        "returns a durable jobId immediately. To finish the work with no further user action, then " +
        "call `status` once with this jobId — it blocks and streams progress until the job completes " +
        "— then call `result` with the same jobId when status is terminal and resultAvailable is true. " +
        "Report the result body, not the status metadata. Do not poll repeatedly.",
      inputSchema: z.object({
        cwd: z.string(),
        prompt: z.string().min(1),
        readOnly: z.boolean().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        shared: z.boolean().optional()
      }),
      outputSchema: jobResultObject,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (input, ctx) => started(ctx, async () => {
      requireCapability(capabilities, "write");
      await readiness?.requireReady();
      return service.submitTask(clientId, compactTaskInput(input));
    })
  );

  server.registerTool(
    "adversarial_review",
    {
      description:
        "Start a strict read-only adversarial Codex review with optional focus; returns a durable " +
        "jobId immediately. To deliver the findings with no further user action, call `status` once " +
        "with this jobId — it blocks and streams progress until it finishes — then call `result` " +
        "with the same jobId and report those findings.",
      inputSchema: z.object({ cwd: z.string(), focus: z.string().optional(), model: z.string().optional() }),
      outputSchema: jobResultObject,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input, ctx) => started(ctx, async () => {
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
      inputSchema: z.object({
        jobId: z.string().uuid().optional(),
        threadId: z.string().optional(),
        prompt: z.string().min(1),
        readOnly: z.boolean().optional()
      }),
      outputSchema: jobResultObject,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (input, ctx) => started(ctx, async () => {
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
      inputSchema: z.object({ jobId: z.string().uuid() }),
      outputSchema: jobResultObject,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ jobId }) => handled(() => toJobResultView(service.result(clientId, jobId)))
  );

  server.registerTool(
    "cancel",
    {
      description: "Cancel an owned queued or running Codex job.",
      inputSchema: z.object({ jobId: z.string().uuid() }),
      outputSchema: z.object({ state: z.string(), job: jobStatusObject }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async ({ jobId }) => handled(async () => {
      const cancelled = await service.cancel(clientId, jobId);
      return { state: cancelled.state, job: toJobStatusView(cancelled.job) };
    })
  );

  server.registerTool(
    "export_result",
    {
      description:
        "Save an owned Codex job's existing result text (or last captured partial) to an absolute " +
        "path inside the workspace. Use this instead of re-running a job just to produce a file.",
      inputSchema: z.object({ jobId: z.string().uuid(), path: z.string() }),
      outputSchema: z.object({ path: z.string(), bytes: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async ({ jobId, path: destination }) => handled(async () => {
      requireCapability(capabilities, "write");
      return service.exportResult(clientId, jobId, destination);
    })
  );

  server.registerTool(
    "recent_jobs",
    {
      description:
        "Recovery only: list this client's recent Codex jobs (id, kind, status, timestamps) when the " +
        "original job id was lost, e.g. after a disconnect. Never returns prompts, sources, or results, " +
        "and never re-runs a job. Do not use it in normal flows; pass a recovered jobId to status/result/cancel.",
      inputSchema: z.object({
        cwd: z.string().optional(),
        states: z
          .array(z.enum(["queued", "running", "completed", "failed", "cancelled", "interrupted"]))
          .optional(),
        limit: z.number().int().min(1).max(100).optional()
      }),
      outputSchema: z.object({
        jobs: z.array(z.object({
          jobId: z.string(),
          kind: jobToolEnum,
          status: jobStatusEnum,
          shared: z.boolean(),
          threadId: z.string().optional(),
          createdAt: z.string(),
          updatedAt: z.string(),
          summary: z.string().optional()
        }))
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (input) => handled(() => service.recentJobs(clientId, {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.states ? { states: input.states } : {}),
      ...(input.limit === undefined ? {} : { limit: input.limit })
    }))
  );

  server.registerTool(
    "artifact",
    {
      description:
        "Read a large owned Job result artifact one bounded chunk at a time; continue from " +
        "`nextOffset` until `eof`. Pass encoding \"utf8\" to get the text itself: a chunk holds " +
        "whole characters, at least one, so always read on from `nextOffset`. The default " +
        "\"base64\" returns the exact bytes. Offsets and limit count bytes.",
      inputSchema: z.object({
        artifactId: z.string().uuid(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(65_536).optional(),
        encoding: z.enum(["base64", "utf8"]).optional()
      }),
      outputSchema: z.object({
        artifactId: z.string(),
        offset: z.number(),
        nextOffset: z.number(),
        size: z.number(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        eof: z.boolean(),
        encoding: z.enum(["base64", "utf8"]),
        data: z.string()
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ artifactId, offset, limit, encoding }) => handled(() => service.artifact(
      clientId,
      artifactId,
      offset ?? 0,
      limit ?? (encoding === "utf8" ? DEFAULT_TEXT_CHUNK_BYTES : 65_536),
      encoding ?? "base64"
    ))
  );

  server.registerTool(
    "transfer",
    {
      description: "Import a host Claude transcript path or an owner-bound uploaded transcript into Codex.",
      inputSchema: z.object({
        cwd: z.string(),
        sourcePath: z.string().optional(),
        uploadId: z.string().uuid().optional()
      }),
      outputSchema: jobResultObject,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input, ctx) => started(ctx, async () => {
      requireCapability(capabilities, "transfer");
      if (input.sourcePath) requireCapability(capabilities, "host_transfer_path");
      await readiness?.requireReady();
      return await service.submitTransfer(clientId, {
        cwd: input.cwd,
        ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
        ...(input.uploadId ? { uploadId: input.uploadId } : {})
      });
    })
  );
}

function requireCapability(capabilities: Set<ClientCapability>, required: ClientCapability): true {
  if (!capabilities.has(required)) {
    throw new CompanionError("FORBIDDEN", `Client lacks required capability: ${required}`);
  }
  return true;
}

// The text block repeats the structured result, as the MCP specification asks for the sake of
// clients that read only `content`; a placeholder there leaves such a client without the result.
function response(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>
  };
}

async function handled(fn: () => unknown | Promise<unknown>) {
  try {
    return response(await fn());
  } catch (error) {
    return failure(error);
  }
}

/** The part of a tool call's context that holds the request's own protocol envelope. */
type EnvelopeContext = { mcpReq: { envelope?: Record<string, unknown> } };

function failure(error: unknown) {
  const classified = classifyError(error);
  const value = { error: { code: classified.code, message: classified.message } };
  return {
    ...response(value),
    isError: true
  };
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
