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
  if (/lacks required capability|does not belong|not shared/i.test(message)) return new CompanionError("FORBIDDEN", message);
  if (/symlink/i.test(message) && /outside|escape/i.test(message)) return new CompanionError("SYMLINK_ESCAPE", message);
  if (/outside .*allowed root|outside this client's allowed roots|escapes configured root/i.test(message)) return new CompanionError("PATH_OUTSIDE_ROOT", message);
  if (/unknown job/i.test(message)) return new CompanionError("JOB_NOT_FOUND", message);
  if (/job is not terminal|result has expired|still running/i.test(message)) return new CompanionError("JOB_NOT_TERMINAL", message);
  if (/transcript|upload|sourcePath|uploadId/i.test(message)) return new CompanionError("TRANSFER_INVALID", message);
  if (/unsupported; expected|incompatible/i.test(message)) return new CompanionError("CODEX_INCOMPATIBLE", message);
  if (/not authenticated|logged in|login/i.test(message)) return new CompanionError("CODEX_UNAUTHENTICATED", message);
  if (/Codex backend unavailable|Codex .* unavailable/i.test(message)) return new CompanionError("CODEX_UNAVAILABLE", message);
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
