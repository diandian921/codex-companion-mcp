export type CompanionErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "PATH_OUTSIDE_ROOT"
  | "SYMLINK_ESCAPE"
  | "CAPACITY_EXCEEDED"
  | "REPO_BUSY"
  | "CODEX_UNAVAILABLE"
  | "CODEX_UNAUTHENTICATED"
  | "CODEX_INCOMPATIBLE"
  | "JOB_NOT_FOUND"
  | "JOB_NOT_TERMINAL"
  | "TRANSFER_INVALID"
  | "CANCEL_TIMEOUT"
  | "INTERNAL_ERROR";

export class CompanionError extends Error {
  readonly code: CompanionErrorCode;

  constructor(code: CompanionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CompanionError";
    this.code = code;
  }
}

export function classifyError(error: unknown): CompanionError {
  if (error instanceof CompanionError) return error;
  if (error instanceof Error && "code" in error && isCompanionErrorCode(error.code)) {
    return new CompanionError(error.code, error.message, { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CompanionError("INTERNAL_ERROR", message);
}

export function isCompanionErrorCode(value: unknown): value is CompanionErrorCode {
  return typeof value === "string" && [
    "UNAUTHENTICATED", "FORBIDDEN", "PATH_OUTSIDE_ROOT", "SYMLINK_ESCAPE",
    "CAPACITY_EXCEEDED", "REPO_BUSY", "CODEX_UNAVAILABLE", "CODEX_UNAUTHENTICATED",
    "CODEX_INCOMPATIBLE", "JOB_NOT_FOUND", "JOB_NOT_TERMINAL", "TRANSFER_INVALID",
    "CANCEL_TIMEOUT", "INTERNAL_ERROR"
  ].includes(value);
}
