import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";

import { DatabaseSync } from "node:sqlite";

import type { ClientTokenRecord } from "../auth/token-authenticator.js";
import { CompanionError } from "../errors.js";

export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type JobTool = "review" | "adversarial_review" | "task" | "resume" | "transfer";

export type JobRecord = {
  jobId: string;
  ownerClientId: string;
  tool: JobTool;
  repoRoot: string;
  status: JobStatus;
  shared: boolean;
  threadId?: string;
  turnId?: string;
  workerPid?: number;
  input?: unknown;
  result?: unknown;
  partialResult?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
};

// Upper bound on the streamed partial-result text kept in SQLite so a crashed/killed job still
// yields its last complete assistant message. Larger messages keep their tail (the final answer).
const MAX_PARTIAL_RESULT_BYTES = 5 * 1024 * 1024;

export type JobEvent = {
  jobId: string;
  seq: number;
  phase: string;
  summary: string;
  createdAt: string;
};

const TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  queued: ["running", "cancelled"],
  running: ["completed", "failed", "cancelled", "interrupted"],
  interrupted: ["queued", "cancelled"],
  completed: [],
  failed: [],
  cancelled: []
};

export class JobStore {
  readonly #db: DatabaseSync;
  readonly #resultTtlMs: number;
  readonly #now: () => number;

  constructor(databasePath: string, options: { resultTtlMs?: number; now?: () => number } = {}) {
    this.#resultTtlMs = options.resultTtlMs ?? 7 * 24 * 60 * 60 * 1_000;
    this.#now = options.now ?? Date.now;
    mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(databasePath);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#migrate();
  }

  close(): void {
    this.#db.close();
  }

  /**
   * Run `work` as one transaction: all of its writes or, if it throws, none. `work` must not
   * open another transaction; none of the store's transactions do.
   */
  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  create(input: {
    ownerClientId: string;
    tool: JobTool;
    repoRoot: string;
    input?: unknown;
    shared?: boolean;
  }): JobRecord {
    return this.#insertJob(input);
  }

  claimStopGate(input: {
    ownerClientId: string;
    sessionKey: string;
    fingerprint: string;
    repoRoot: string;
    input: unknown;
    leaseTtlMs?: number;
  }): { job: JobRecord; reused: boolean; supersededJobId?: string } {
    return this.#transaction(() => {
      const nowMs = this.#now();
      const now = new Date(nowMs).toISOString();
      const lease = this.#db.prepare(
        `SELECT l.fingerprint, l.job_id, l.expires_at, j.status, j.result_json, j.result_expires_at
         FROM stop_gate_leases l JOIN jobs j ON j.job_id = l.job_id
         WHERE l.owner_client_id = ? AND l.session_key = ?`
      ).get(input.ownerClientId, input.sessionKey) as DbStopGateLease | undefined;
      const leaseIsActive = lease && (lease.status === "queued" || lease.status === "running");
      const active = leaseIsActive &&
        lease.fingerprint === input.fingerprint;
      const reusableCompleted = lease?.status === "completed" &&
        lease.fingerprint === input.fingerprint &&
        lease.expires_at > now &&
        lease.result_json !== null &&
        (lease.result_expires_at === null || lease.result_expires_at > now);
      if (active || reusableCompleted) {
        if (active) {
          this.#db.prepare(
            "UPDATE stop_gate_leases SET expires_at = ?, updated_at = ? WHERE owner_client_id = ? AND session_key = ?"
          ).run(new Date(nowMs + (input.leaseTtlMs ?? 60 * 60 * 1_000)).toISOString(), now, input.ownerClientId, input.sessionKey);
        }
        return { job: this.require(lease.job_id), reused: true };
      }

      const job = this.#insertJob({
        ownerClientId: input.ownerClientId,
        tool: "task",
        repoRoot: input.repoRoot,
        input: input.input
      });
      const expiresAt = new Date(nowMs + (input.leaseTtlMs ?? 60 * 60 * 1_000)).toISOString();
      this.#db.prepare(
        `INSERT INTO stop_gate_leases
         (owner_client_id, session_key, fingerprint, job_id, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_client_id, session_key) DO UPDATE SET
         fingerprint = excluded.fingerprint, job_id = excluded.job_id,
         expires_at = excluded.expires_at, updated_at = excluded.updated_at`
      ).run(input.ownerClientId, input.sessionKey, input.fingerprint, job.jobId, expiresAt, now);
      return {
        job,
        reused: false,
        ...(leaseIsActive && lease.fingerprint !== input.fingerprint
          ? { supersededJobId: lease.job_id }
          : {})
      };
    });
  }

  pruneExpiredStopGateLeases(now = new Date(this.#now())): number {
    return Number(this.#db.prepare(
      `DELETE FROM stop_gate_leases WHERE expires_at <= ? AND job_id IN
       (SELECT job_id FROM jobs WHERE status NOT IN ('queued', 'running'))`
    ).run(now.toISOString()).changes);
  }

  #insertJob(input: {
    ownerClientId: string;
    tool: JobTool;
    repoRoot: string;
    input?: unknown;
    shared?: boolean;
  }): JobRecord {
    const now = new Date(this.#now()).toISOString();
    const jobId = randomUUID();
    this.#db
      .prepare(
        `INSERT INTO jobs
         (job_id, owner_client_id, tool, repo_root, status, shared, input_json, created_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`
      )
      .run(
        jobId,
        input.ownerClientId,
        input.tool,
        input.repoRoot,
        input.shared ? 1 : 0,
        input.input === undefined ? null : JSON.stringify(input.input),
        now
      );
    return this.require(jobId);
  }

  get(jobId: string): JobRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as DbJob | undefined;
    return row ? mapJob(row) : undefined;
  }

  require(jobId: string): JobRecord {
    const job = this.get(jobId);
    if (!job) throw new CompanionError("JOB_NOT_FOUND", `Unknown job: ${jobId}`);
    return job;
  }

  listQueued(): JobRecord[] {
    return (
      this.#db
        .prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at, rowid")
        .all() as DbJob[]
    ).map(mapJob);
  }

  listRunning(): JobRecord[] {
    return (
      this.#db.prepare("SELECT * FROM jobs WHERE status = 'running' ORDER BY created_at, rowid").all() as DbJob[]
    ).map(mapJob);
  }

  listByOwner(ownerClientId: string): JobRecord[] {
    return (
      this.#db
        .prepare("SELECT * FROM jobs WHERE owner_client_id = ? ORDER BY created_at DESC, rowid DESC")
        .all(ownerClientId) as DbJob[]
    ).map(mapJob);
  }

  recentByOwner(
    ownerClientId: string,
    options: { repoRoot?: string; states?: JobStatus[]; limit?: number } = {}
  ): JobRecord[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
    const states = options.states?.length ? [...new Set(options.states)] : undefined;
    const clauses = ["owner_client_id = ?"];
    const params: Array<string | number> = [ownerClientId];
    if (options.repoRoot) {
      clauses.push("repo_root = ?");
      params.push(options.repoRoot);
    }
    if (states) {
      clauses.push(`status IN (${states.map(() => "?").join(", ")})`);
      params.push(...states);
    }
    params.push(limit);
    return (
      this.#db
        .prepare(
          `SELECT * FROM jobs WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`
        )
        .all(...params) as DbJob[]
    ).map(mapJob);
  }

  listClients(): ClientTokenRecord[] {
    return (
      this.#db.prepare("SELECT * FROM clients ORDER BY client_id").all() as DbClient[]
    ).map(mapClient);
  }

  upsertClient(record: ClientTokenRecord): void {
    this.#db.prepare(
      `INSERT INTO clients
       (client_id, token_hash, pending_token_hash, capabilities_json, allowed_roots_json,
        max_active_jobs, profile, mcp_servers_json, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET token_hash = excluded.token_hash,
       pending_token_hash = excluded.pending_token_hash,
       capabilities_json = excluded.capabilities_json,
       allowed_roots_json = excluded.allowed_roots_json,
       max_active_jobs = excluded.max_active_jobs, profile = excluded.profile,
       mcp_servers_json = excluded.mcp_servers_json,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`
    ).run(
      record.clientId,
      record.tokenHash,
      record.pendingTokenHash ?? null,
      JSON.stringify(record.capabilities ?? []),
      JSON.stringify(record.allowedRoots ?? []),
      record.maxActiveJobs ?? 1,
      record.profile ?? "sandboxed",
      JSON.stringify(record.mcpServers ?? []),
      record.enabled ? 1 : 0,
      new Date().toISOString()
    );
  }

  deleteClient(clientId: string): boolean {
    return this.#db.prepare("DELETE FROM clients WHERE client_id = ?").run(clientId).changes > 0;
  }

  revokeClient(clientId: string): boolean {
    return this.#db
      .prepare("UPDATE clients SET enabled = 0, updated_at = ? WHERE client_id = ?")
      .run(new Date().toISOString(), clientId).changes > 0;
  }

  findAccessibleByThread(ownerClientId: string, threadId: string): JobRecord | undefined {
    const row = this.#db
      .prepare(
        "SELECT * FROM jobs WHERE (owner_client_id = ? OR shared = 1) AND thread_id = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(ownerClientId, threadId) as DbJob | undefined;
    return row ? mapJob(row) : undefined;
  }

  transition(
    jobId: string,
    next: JobStatus,
    update: {
      workerPid?: number | null;
      threadId?: string;
      turnId?: string;
      result?: unknown;
      errorCode?: string;
      errorMessage?: string;
    } = {}
  ): JobRecord {
    return this.#transaction(() => {
      const current = this.require(jobId);
      if (!TRANSITIONS[current.status].includes(next)) {
        throw new Error(`Illegal job transition: ${current.status} -> ${next}`);
      }
      const nowMs = this.#now();
      const now = new Date(nowMs).toISOString();
      const startedAt = next === "running" ? now : current.startedAt ?? null;
      const terminal = ["completed", "failed", "cancelled", "interrupted"].includes(next);
      const finishedAt = terminal ? now : null;
      // Give every terminal job a result TTL so both its result and any streamed partial-result
      // text are pruned together after the retention window.
      const resultExpiresAt = terminal
        ? new Date(nowMs + this.#resultTtlMs).toISOString()
        : null;
      this.#db
        .prepare(
          `UPDATE jobs SET status = ?, worker_pid = ?, thread_id = COALESCE(?, thread_id),
           turn_id = COALESCE(?, turn_id), result_json = COALESCE(?, result_json),
           error_code = ?, error_message = ?, started_at = ?, finished_at = ?,
           result_expires_at = COALESCE(?, result_expires_at)
           WHERE job_id = ?`
        )
        .run(
          next,
          update.workerPid ?? null,
          update.threadId ?? null,
          update.turnId ?? null,
          update.result === undefined ? null : JSON.stringify(update.result),
          update.errorCode ?? null,
          update.errorMessage ?? null,
          startedAt,
          finishedAt,
          resultExpiresAt,
          jobId
        );
      return this.require(jobId);
    });
  }

  updateRuntime(
    jobId: string,
    update: { workerPid?: number; threadId?: string; turnId?: string }
  ): JobRecord {
    const current = this.require(jobId);
    if (current.status !== "running") throw new Error("Runtime metadata can only update a running job.");
    this.#db.prepare(
      `UPDATE jobs SET worker_pid = COALESCE(?, worker_pid), thread_id = COALESCE(?, thread_id),
       turn_id = COALESCE(?, turn_id) WHERE job_id = ? AND status = 'running'`
    ).run(update.workerPid ?? null, update.threadId ?? null, update.turnId ?? null, jobId);
    return this.require(jobId);
  }

  setPartialResult(jobId: string, text: string): void {
    const bytes = Buffer.byteLength(text);
    const bounded = bytes <= MAX_PARTIAL_RESULT_BYTES
      ? text
      : Buffer.from(text).subarray(bytes - MAX_PARTIAL_RESULT_BYTES).toString("utf8");
    this.#db.prepare("UPDATE jobs SET partial_result = ? WHERE job_id = ?").run(bounded, jobId);
  }

  appendEvent(jobId: string, phase: string, summary: string): JobEvent {
    const safeSummary = summary.slice(0, 2_000);
    const createdAt = new Date(this.#now()).toISOString();
    const seq = this.#transaction(() => {
      this.require(jobId);
      const row = this.#db
        .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM job_events WHERE job_id = ?")
        .get(jobId) as { seq: number };
      this.#db
        .prepare(
          "INSERT INTO job_events (job_id, seq, phase, summary, created_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(jobId, row.seq, phase, safeSummary, createdAt);
      return row.seq;
    });
    return { jobId, seq, phase, summary: safeSummary, createdAt };
  }

  events(jobId: string, afterSeq = 0, limit = 200): JobEvent[] {
    const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 1_000);
    return (
      this.#db
        .prepare("SELECT * FROM job_events WHERE job_id = ? AND seq > ? ORDER BY seq LIMIT ?")
        .all(jobId, afterSeq, boundedLimit) as DbEvent[]
    ).map(mapEvent);
  }

  lastEvent(jobId: string): JobEvent | undefined {
    const row = this.#db
      .prepare("SELECT * FROM job_events WHERE job_id = ? ORDER BY seq DESC LIMIT 1")
      .get(jobId) as DbEvent | undefined;
    return row && mapEvent(row);
  }

  /** How long a finished job's input, result and events are kept before they are redacted. */
  get resultTtlMs(): number {
    return this.#resultTtlMs;
  }

  reconcileInterrupted(): number {
    const nowMs = this.#now();
    const now = new Date(nowMs).toISOString();
    const resultExpiresAt = new Date(nowMs + this.#resultTtlMs).toISOString();
    return Number(this.#db
      .prepare(
        `UPDATE jobs SET status = 'interrupted', worker_pid = NULL, finished_at = ?,
         result_expires_at = ?, error_code = 'DAEMON_RESTARTED',
         error_message = 'Daemon restarted while the job was running.'
         WHERE status = 'running'`
      )
      .run(now, resultExpiresAt).changes);
  }

  pruneExpiredResults(now = new Date(this.#now())): number {
    const cutoff = now.toISOString();
    return this.#transaction(() => {
      const redacted = Number(this.#db.prepare(
        `UPDATE jobs SET input_json = NULL, result_json = NULL, partial_result = NULL,
         error_message = NULL
         WHERE result_expires_at IS NOT NULL AND result_expires_at <= ? AND
         (input_json IS NOT NULL OR result_json IS NOT NULL OR partial_result IS NOT NULL OR
          error_message IS NOT NULL OR EXISTS (
            SELECT 1 FROM job_events WHERE job_events.job_id = jobs.job_id
          ))`
      ).run(cutoff).changes);
      this.#db.prepare(
        `DELETE FROM job_events WHERE job_id IN (
           SELECT job_id FROM jobs WHERE result_expires_at IS NOT NULL AND result_expires_at <= ?
         )`
      ).run(cutoff);
      return redacted;
    });
  }

  expiredResultJobIds(now = new Date(this.#now())): string[] {
    return (
      this.#db.prepare(
        `SELECT job_id FROM jobs WHERE result_expires_at IS NOT NULL AND result_expires_at <= ? AND
         (input_json IS NOT NULL OR result_json IS NOT NULL OR partial_result IS NOT NULL OR
          error_message IS NOT NULL OR EXISTS (
            SELECT 1 FROM job_events WHERE job_events.job_id = jobs.job_id
          ))`
      ).all(now.toISOString()) as Array<{ job_id: string }>
    ).map((row) => row.job_id);
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        owner_client_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        status TEXT NOT NULL,
        shared INTEGER NOT NULL DEFAULT 0,
        thread_id TEXT,
        turn_id TEXT,
        worker_pid INTEGER,
        input_json TEXT,
        result_json TEXT,
        result_expires_at TEXT,
        partial_result TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS job_events (
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        phase TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (job_id, seq)
      );
      CREATE TABLE IF NOT EXISTS clients (
        client_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        pending_token_hash TEXT,
        capabilities_json TEXT NOT NULL,
        allowed_roots_json TEXT NOT NULL DEFAULT '[]',
        max_active_jobs INTEGER NOT NULL DEFAULT 1,
        profile TEXT NOT NULL DEFAULT 'sandboxed',
        mcp_servers_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stop_gate_leases (
        owner_client_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_client_id, session_key)
      );
      CREATE INDEX IF NOT EXISTS jobs_owner_created ON jobs(owner_client_id, created_at);
    `);
    const columns = this.#db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "shared")) {
      this.#db.exec("ALTER TABLE jobs ADD COLUMN shared INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((column) => column.name === "result_expires_at")) {
      this.#db.exec("ALTER TABLE jobs ADD COLUMN result_expires_at TEXT");
    }
    const clientColumns = this.#db.prepare("PRAGMA table_info(clients)").all() as Array<{ name: string }>;
    if (!clientColumns.some((column) => column.name === "allowed_roots_json")) {
      this.#db.exec("ALTER TABLE clients ADD COLUMN allowed_roots_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!clientColumns.some((column) => column.name === "max_active_jobs")) {
      this.#db.exec("ALTER TABLE clients ADD COLUMN max_active_jobs INTEGER NOT NULL DEFAULT 1");
    }
    if (!clientColumns.some((column) => column.name === "pending_token_hash")) {
      this.#db.exec("ALTER TABLE clients ADD COLUMN pending_token_hash TEXT");
    }
    if (!columns.some((column) => column.name === "partial_result")) {
      this.#db.exec("ALTER TABLE jobs ADD COLUMN partial_result TEXT");
    }
    // Clients recorded before profiles existed keep what they had: the sandboxed profile.
    if (!clientColumns.some((column) => column.name === "profile")) {
      this.#db.exec("ALTER TABLE clients ADD COLUMN profile TEXT NOT NULL DEFAULT 'sandboxed'");
    }
    if (!clientColumns.some((column) => column.name === "mcp_servers_json")) {
      this.#db.exec("ALTER TABLE clients ADD COLUMN mcp_servers_json TEXT NOT NULL DEFAULT '[]'");
    }
    this.#db.exec("PRAGMA user_version = 10");
  }
}

type DbJob = {
  job_id: string;
  owner_client_id: string;
  tool: JobTool;
  repo_root: string;
  status: JobStatus;
  shared: number;
  thread_id: string | null;
  turn_id: string | null;
  worker_pid: number | null;
  input_json: string | null;
  result_json: string | null;
  result_expires_at: string | null;
  partial_result: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type DbEvent = {
  job_id: string;
  seq: number;
  phase: string;
  summary: string;
  created_at: string;
};

type DbClient = {
  client_id: string;
  token_hash: string;
  pending_token_hash: string | null;
  capabilities_json: string;
  allowed_roots_json: string;
  max_active_jobs: number;
  profile: string;
  mcp_servers_json: string;
  enabled: number;
};

type DbStopGateLease = {
  fingerprint: string;
  job_id: string;
  expires_at: string;
  status: JobStatus;
  result_json: string | null;
  result_expires_at: string | null;
};

function mapEvent(row: DbEvent): JobEvent {
  return { jobId: row.job_id, seq: row.seq, phase: row.phase, summary: row.summary, createdAt: row.created_at };
}

function mapJob(row: DbJob): JobRecord {
  return {
    jobId: row.job_id,
    ownerClientId: row.owner_client_id,
    tool: row.tool,
    repoRoot: row.repo_root,
    status: row.status,
    shared: row.shared === 1,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    ...(row.worker_pid === null ? {} : { workerPid: row.worker_pid }),
    ...(row.input_json ? { input: JSON.parse(row.input_json) } : {}),
    ...(row.result_json ? { result: JSON.parse(row.result_json) } : {}),
    ...(row.partial_result ? { partialResult: row.partial_result } : {}),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    createdAt: row.created_at,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.finished_at ? { finishedAt: row.finished_at } : {})
  };
}

function mapClient(row: DbClient): ClientTokenRecord {
  return {
    clientId: row.client_id,
    tokenHash: row.token_hash,
    ...(row.pending_token_hash ? { pendingTokenHash: row.pending_token_hash } : {}),
    enabled: row.enabled === 1,
    capabilities: JSON.parse(row.capabilities_json) as NonNullable<ClientTokenRecord["capabilities"]>,
    allowedRoots: JSON.parse(row.allowed_roots_json) as string[],
    maxActiveJobs: row.max_active_jobs,
    // Anything but the one value that widens access reads as sandboxed.
    profile: row.profile === "local" ? "local" : "sandboxed",
    ...(row.mcp_servers_json !== "[]" ? { mcpServers: JSON.parse(row.mcp_servers_json) as string[] } : {})
  };
}
