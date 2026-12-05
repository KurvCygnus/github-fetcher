import { describe, expect, it } from "vitest";
import {
  GithubError,
  decodeHttpErrorBody,
  guidedError,
  mapHttpError,
} from "../../src/core/errors.js";

describe("guidedError", () => {
  it("carries the hint in details and mirrors it at top level", () => {
    const error = guidedError("invalid_params", "bad input", "try github_capabilities", {
      status: 422,
    });
    expect(error.details.hint).toBe("try github_capabilities");
    expect(error.details.status).toBe(422);
    expect((error as unknown as { hint: string }).hint).toBe("try github_capabilities");
  });

  it("defaults details to just the hint", () => {
    const error = guidedError("invalid_params", "bad input", "try github_capabilities");
    expect(error.details).toEqual({ hint: "try github_capabilities" });
  });

  it("spreads the hint into toResult for the MCP envelope", () => {
    const error = guidedError("invalid_params", "bad input", "try github_capabilities");
    expect(error.toResult().error).toMatchObject({
      code: "invalid_params",
      message: "bad input",
      hint: "try github_capabilities",
    });
  });
});

describe("GithubError", () => {
  it("serializes code, message, and details", () => {
    const error = new GithubError("rate_limited", "slow down", { remaining: 0 });
    expect(error.toResult()).toEqual({
      error: { code: "rate_limited", message: "slow down", remaining: 0 },
    });
  });
});

describe("mapHttpError", () => {
  it("maps 401 to auth_failed", () => {
    const error = mapHttpError(401, "Bad credentials");
    expect(error.code).toBe("auth_failed");
    expect(error.details.hint).toBe(
      "The token was rejected. Run github_doctor to inspect auth, or let the server refresh from git credential store.",
    );
  });

  it("maps 404 to not_found", () => {
    const error = mapHttpError(404, "Not Found");
    expect(error.code).toBe("not_found");
    expect(error.details.hint).toBe(
      "Check the path, ref, or repo arguments; a wrong branch or missing file yields this error. github_tree can list what does exist.",
    );
  });

  it("maps 422 to invalid_params", () => {
    const error = mapHttpError(422, "Validation Failed");
    expect(error.code).toBe("invalid_params");
    expect(error.details.hint).toBe(
      "The request was structurally invalid for this endpoint; check argument combinations in github_capabilities.",
    );
  });

  it("maps 500 to upstream and keeps the status", () => {
    const error = mapHttpError(500, "Server Error");
    expect(error.code).toBe("upstream");
    expect(error.details.status).toBe(500);
    expect(error.details.hint).toBe(
      "Transient GitHub error; retry with fresh:true or check github_rate_limit.",
    );
  });

  it("maps 403 without a rate-limit reset to upstream", () => {
    const error = mapHttpError(403, "Forbidden");
    expect(error.code).toBe("upstream");
    expect(error.details.hint).toBe(
      "Transient GitHub error; retry with fresh:true or check github_rate_limit.",
    );
  });

  it("maps 403 with an exhausted rate limit to rate_limited", () => {
    const headers = new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "4102444800",
    });
    const error = mapHttpError(403, "API rate limit exceeded", headers);
    expect(error.code).toBe("rate_limited");
    expect(error.details).toMatchObject({
      resource: "core",
      limit: undefined,
      remaining: 0,
      //* 4102444800 s is 2100-01-01T00:00:00.000Z; the epoch is arbitrary, only the conversion matters.
      reset_at: "2100-01-01T00:00:00.000Z",
    });
    //* Without a retry-after header the seconds come from the reset epoch, which
    //* the fixture pins far in the future so the countdown stays positive.
    expect(error.details.retry_after_s).toBeGreaterThan(0);
    expect(error.details.hint).toBe(
      "Core quota exhausted or secondary limit hit. Wait for reset or use github_rate_limit; cache hits do not consume quota.",
    );
  });

  it("prefers a numeric retry-after header over the reset epoch", () => {
    const headers = new Headers({ "retry-after": "2" });
    const error = mapHttpError(429, "Too Many Requests", headers);
    expect(error.code).toBe("rate_limited");
    expect(error.details.retry_after_s).toBe(2);
    expect(error.details.hint).toBe(
      "Core quota exhausted or secondary limit hit. Wait for reset or use github_rate_limit; cache hits do not consume quota.",
    );
  });
});

describe("decodeHttpErrorBody", () => {
  it("extracts the message and documentation url from a JSON body", () => {
    const body = JSON.stringify({
      message: "Not Found",
      documentation_url: "https://docs.github.com/rest",
    });
    expect(decodeHttpErrorBody(body)).toEqual({
      message: "Not Found",
      documentation_url: "https://docs.github.com/rest",
    });
  });

  it("falls back to the raw text when the body is not JSON", () => {
    expect(decodeHttpErrorBody("<html>gateway timeout</html>")).toEqual({
      message: "<html>gateway timeout</html>",
    });
  });

  it("falls back to the raw text when message is not a string", () => {
    expect(decodeHttpErrorBody('{"message":42}')).toEqual({ message: '{"message":42}' });
  });
});
