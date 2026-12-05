export type ErrorCode =
  | "auth_missing"
  | "auth_failed"
  | "rate_limited"
  | "not_found"
  | "network"
  | "upstream"
  | "invalid_params"
  | "unsupported";

export class GithubError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "GithubError";
    this.code = code;
    this.details = details;
  }

  toResult(): { error: { code: ErrorCode; message: string } & Record<string, unknown> } {
    return { error: { code: this.code, message: this.message, ...this.details } };
  }
}

//! Number(null) === 0, so raw header text must be inspected before calling Number();
//! otherwise a missing header masquerades as a zero count instead of unknown.
function numericHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name)?.trim();
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resetAtFromHeader(headers: Headers): string | null {
  const raw = headers.get("x-ratelimit-reset")?.trim();
  if (raw === undefined || raw === "") return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;
}

//! retry-after comes in two shapes (RFC 9110): delay-seconds or an HTTP date.
//! Precedence is numeric retry-after, then date retry-after, then the reset
//! epoch; with none of them the wait is simply unknown and the key is omitted
//! rather than guessed as zero.
function retryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (raw !== undefined && raw !== "") {
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return seconds;
    const atMs = Date.parse(raw);
    if (!Number.isNaN(atMs)) return Math.max(0, Math.round((atMs - Date.now()) / 1000));
  }
  const resetSeconds = numericHeader(headers, "x-ratelimit-reset");
  if (resetSeconds !== undefined) {
    return Math.max(0, resetSeconds - Math.floor(Date.now() / 1000));
  }
  return undefined;
}

function rateLimitDetails(headers: Headers): Record<string, unknown> {
  const details: Record<string, unknown> = {
    resource: "core",
    limit: numericHeader(headers, "x-ratelimit-limit"),
    remaining: numericHeader(headers, "x-ratelimit-remaining"),
    reset_at: resetAtFromHeader(headers),
  };
  const retryAfter = retryAfterSeconds(headers);
  if (retryAfter !== undefined) details.retry_after_s = retryAfter;
  return details;
}

//* Dual placement — details.hint feeds the MCP envelope, the mirrored property feeds direct callers
export function guidedError(
  code: ErrorCode,
  message: string,
  hint: string,
  details: Record<string, unknown> = {},
): GithubError {
  const error = new GithubError(code, message, { ...details, hint });
  return Object.assign(error, { hint });
}

//* Status-based recovery hints, attached by mapHttpError via guidedError; exact
//* strings are pinned by test/core/errors.test.ts.
const HINT_NOT_FOUND =
  "Check the path, ref, or repo arguments; a wrong branch or missing file yields this error. github_tree can list what does exist.";
const HINT_AUTH =
  "The token was rejected. Run github_doctor to inspect auth, or let the server refresh from git credential store.";
const HINT_INVALID_PARAMS =
  "The request was structurally invalid for this endpoint; check argument combinations in github_capabilities.";
const HINT_RATE_LIMIT =
  "Core quota exhausted or secondary limit hit. Wait for reset or use github_rate_limit; cache hits do not consume quota.";
const HINT_UPSTREAM = "Transient GitHub error; retry with fresh:true or check github_rate_limit.";

export function mapHttpError(
  status: number,
  message: string,
  headers?: Headers,
): GithubError {
  if (status === 401) return guidedError("auth_failed", message, HINT_AUTH, { status });
  if (status === 404) return guidedError("not_found", message, HINT_NOT_FOUND, { status });
  if (status === 422) {
    return guidedError("invalid_params", message, HINT_INVALID_PARAMS, { status });
  }

  if ((status === 403 || status === 429) && headers) {
    const remaining = numericHeader(headers, "x-ratelimit-remaining");
    const retryAfter = headers.get("retry-after");
    if (remaining === 0 || retryAfter !== null) {
      return guidedError("rate_limited", message, HINT_RATE_LIMIT, rateLimitDetails(headers));
    }
  }

  return guidedError("upstream", message, HINT_UPSTREAM, { status });
}

export function toGithubError(error: unknown): GithubError {
  if (error instanceof GithubError) return error;
  if (error instanceof Error) return new GithubError("network", error.message);
  return new GithubError("network", String(error));
}

export function decodeHttpErrorBody(
  text: string,
): { message: string; documentation_url?: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const message = typeof record.message === "string" ? record.message : text;
      const documentationUrl =
        typeof record.documentation_url === "string" ? record.documentation_url : undefined;
      return documentationUrl ? { message, documentation_url: documentationUrl } : { message };
    }
  } catch {
    //* Error bodies from proxies or gateways are routinely plain text.
  }
  return { message: text };
}
