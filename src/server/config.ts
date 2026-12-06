import os from "node:os";
import path from "node:path";

import * as z from "zod/v4";

import { compatibilityModes, type CompatibilityMode } from "../backend/readiness-gate.js";

export type DaemonConfig = {
  projectRoot: string;
  stateRoot: string;
  hostRoot: string;
  publicRoots: string[];
  hostCodexHome: string;
  // Directories of host skills that sandboxed clients' Codex loads as its user's own.
  sharedSkillRoots: string[];
  host: "127.0.0.1";
  port: number;
  resultTtlMs: number;
  cancelGraceMs: number;
  statusMaxWaitMs: number;
  retentionIntervalMs: number;
  // How long the daemon stays without requests or jobs before it exits; absent: it never does.
  // Only a daemon started on demand sets it: one a service manager keeps alive must not exit.
  idleExitMs?: number;
  // Where the daemon keeps the token of the host user's own client, issued on start; absent:
  // it issues none.
  localTokenFile?: string;
  supportedCodexVersion: string;
  versionMode: CompatibilityMode;
};

const portSchema = z.number().finite().int().min(0).max(65_535);
const ttlDaysSchema = z.number().finite().gt(0).max(3_650);
const cancelGraceSchema = z.number().finite().int().min(0).max(60_000);
const statusWaitSchema = z.number().finite().int().min(1).max(600_000);
const retentionIntervalSchema = z.number().finite().int().min(1_000).max(7 * 24 * 60 * 60 * 1_000);
const idleExitSchema = z.number().finite().int().min(100).max(24 * 60 * 60 * 1_000);

export function parseDaemonConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const home = path.resolve(env.HOME ?? os.homedir());
  const projectRoot = path.resolve(env.CODEX_COMPANION_PROJECT_ROOT ?? process.cwd());
  const stateRoot = path.resolve(env.CODEX_COMPANION_STATE_ROOT ?? path.join(home, ".codex-companion"));
  const hostRoot = path.resolve(env.CODEX_COMPANION_WORKSPACE ?? path.join(home, "workspace"));
  const publicRoots = (env.CODEX_COMPANION_PUBLIC_ROOTS ?? `/workspace,${hostRoot}`)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (publicRoots.length === 0) throw new Error("CODEX_COMPANION_PUBLIC_ROOTS must contain at least one root.");
  if (publicRoots.some((root) => !path.isAbsolute(root))) {
    throw new Error("CODEX_COMPANION_PUBLIC_ROOTS must contain only absolute paths.");
  }
  const sharedSkillRoots = (env.CODEX_COMPANION_SHARED_SKILLS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (sharedSkillRoots.some((root) => !path.isAbsolute(root))) {
    throw new Error("CODEX_COMPANION_SHARED_SKILLS must contain only absolute paths.");
  }
  const host = env.CODEX_COMPANION_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new Error("CODEX_COMPANION_HOST must be 127.0.0.1.");
  }
  const resultTtlDays = numericEnv(env, "CODEX_COMPANION_RESULT_TTL_DAYS", 7, ttlDaysSchema);
  const versionMode = z.enum(compatibilityModes).safeParse(env.CODEX_COMPANION_CODEX_VERSION_MODE ?? "warn");
  if (!versionMode.success) {
    throw new Error(`CODEX_COMPANION_CODEX_VERSION_MODE must be one of: ${compatibilityModes.join(", ")}.`);
  }
  const supportedCodexVersions = (env.CODEX_COMPANION_SUPPORTED_CODEX_VERSION ?? "0.144.1")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (supportedCodexVersions.length === 0) {
    throw new Error("CODEX_COMPANION_SUPPORTED_CODEX_VERSION must contain at least one version.");
  }
  return {
    projectRoot,
    stateRoot,
    hostRoot,
    publicRoots,
    hostCodexHome: path.resolve(env.CODEX_HOME ?? path.join(home, ".codex")),
    sharedSkillRoots: [...new Set(sharedSkillRoots.map((root) => path.resolve(root)))],
    host,
    port: numericEnv(env, "CODEX_COMPANION_PORT", 47_831, portSchema),
    resultTtlMs: resultTtlDays * 24 * 60 * 60 * 1_000,
    cancelGraceMs: numericEnv(env, "CODEX_COMPANION_CANCEL_GRACE_MS", 3_000, cancelGraceSchema),
    statusMaxWaitMs: numericEnv(env, "CODEX_COMPANION_STATUS_MAX_WAIT_MS", 120_000, statusWaitSchema),
    retentionIntervalMs: numericEnv(
      env,
      "CODEX_COMPANION_RETENTION_INTERVAL_MS",
      60 * 60 * 1_000,
      retentionIntervalSchema
    ),
    ...(env.CODEX_COMPANION_IDLE_EXIT_MS === undefined
      ? {}
      : { idleExitMs: numericEnv(env, "CODEX_COMPANION_IDLE_EXIT_MS", 0, idleExitSchema) }),
    ...(env.CODEX_COMPANION_LOCAL_TOKEN_FILE ? { localTokenFile: path.resolve(env.CODEX_COMPANION_LOCAL_TOKEN_FILE) } : {}),
    supportedCodexVersion: [...new Set(supportedCodexVersions)].join(","),
    versionMode: versionMode.data
  };
}

function numericEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  schema: z.ZodType<number>
): number {
  const raw = env[key];
  if (raw !== undefined && raw.trim() === "") throw new Error(`${key} must be a number.`);
  const parsed = raw === undefined ? fallback : Number(raw);
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const detail = result.error.issues.map((issue) => issue.message).join("; ");
    throw new Error(`${key} is invalid: ${detail}`);
  }
  return result.data;
}
