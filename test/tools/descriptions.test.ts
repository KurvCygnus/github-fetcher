import { describe, expect, it, vi } from "vitest";
import type { GitHubApi } from "../../src/core/github.js";
import { repoTool } from "../../src/tools/repo.js";
import { allTools } from "../../src/tools/registry.js";
import { searchReposTool } from "../../src/tools/search.js";
import { treeTool } from "../../src/tools/tree.js";
import { makeConfig } from "../helpers.js";

//* The registry legitimately uses two declaration forms: "Returns {...}" and
//* "Returns <noun> fields {...}" (github_issue, github_pr, and
//* github_workflow_run name their primary object before the key list), and a few
//* descriptions (github_rate_limit, github_issue, github_pr, github_workflow_run)
//* append prose after the brace list. The parser therefore reads the brace list
//* after the LAST "Returns" and splits only its top-level fields, which covers
//* every registered form.
function declaredFields(description: string): string[] {
  const returns = description.lastIndexOf("Returns ");
  if (returns === -1) return [];
  const open = description.indexOf("{", returns);
  const close = description.lastIndexOf("}");
  if (open === -1 || close === -1 || close < open) return [];
  const fields: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of description.slice(open + 1, close)) {
    if (char === "{" || char === "[" || char === "(") depth += 1;
    if (char === "}" || char === "]" || char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      fields.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  fields.push(current);
  return fields
    .map((field) => /^[a-z_][a-z0-9_]*/.exec(field.trim())?.[0])
    .filter((name): name is string => name !== undefined);
}

describe("tool descriptions", () => {
  it("declares a parsable output envelope in every description", () => {
    for (const tool of allTools) {
      const fields = declaredFields(tool.description);
      expect(fields.length, tool.name).toBeGreaterThan(0);
      expect(new Set(fields).size, tool.name).toBe(fields.length);
    }
  });

  it("describes doctor proxy reachability as its own API probe", () => {
    const doctor = allTools.find((tool) => tool.name === "github_doctor");
    expect(doctor).toBeDefined();
    const description = doctor!.description;
    expect(description).toContain("doctor's own API probe");
    expect(description).not.toContain("TCP reachability probe");
  });

  it("documents the api last-resort acknowledgement without changing its envelope", () => {
    const api = allTools.find((tool) => tool.name === "github_api_get")!;
    expect(api.description).toContain("Call github_capabilities first");
    expect(api.description).toContain("rejects unless ihaveto: true");
    expect(declaredFields(api.description).sort(), api.name).toEqual([
      "body", "content_type", "meta", "pagination", "status", "truncated",
    ]);
  });

  it("declares exactly the github_repo handler's fields", async () => {
    //? A concrete vi.fn return cannot satisfy the generic api<T> signature, so the
    //! mock literal is asserted to GitHubApi; assertions still inspect the same mock.
    //? The fixture result omits `cache`, so `meta` stays absent and the output
    //* keeps exactly the fixed keys the Returns sentence declares; meta presence
    //* is covered by meta.test.ts and the per-tool suites.
    const client = {
      api: vi.fn(async () => ({
        data: {
          full_name: "octocat/Hello-World",
          description: "My first repository on GitHub!",
          private: false,
          html_url: "https://github.com/octocat/Hello-World",
          default_branch: "master",
          stargazers_count: 3875,
          forks_count: 7285,
          open_issues_count: 1500,
          has_issues: true,
          has_discussions: false,
          language: null,
          license: null,
          topics: ["octocat"],
          archived: false,
          pushed_at: "2024-01-02T00:00:00Z",
          created_at: "2011-01-26T19:01:12Z",
        },
        headers: new Headers(),
        status: 200,
        contentType: "application/json",
      })),
      apiRaw: vi.fn(),
      raw: vi.fn(),
    } as unknown as GitHubApi;
    const output = await repoTool.handler(
      { repo: "octocat/Hello-World" },
      { client, config: makeConfig(), authFingerprint: "abc" },
    );
    expect(declaredFields(repoTool.description).sort(), repoTool.name).toEqual(
      Object.keys(output).sort(),
    );
  });

  it("declares exactly the github_search_repos handler's fields", async () => {
    const client = {
      api: vi.fn(async () => ({
        data: {
          total_count: 1,
          incomplete_results: false,
          items: [
            {
              full_name: "rust-lang/rust",
              description: "Empowering everyone",
              private: false,
              stargazers_count: 100,
              forks_count: 10,
              language: "Rust",
              topics: ["rust"],
              license: { spdx_id: "MIT OR Apache-2.0" },
              updated_at: "2024-01-01T00:00:00Z",
              html_url: "https://github.com/rust-lang/rust",
            },
          ],
        },
        headers: new Headers(),
        status: 200,
        contentType: "application/json",
      })),
      apiRaw: vi.fn(),
      raw: vi.fn(),
    } as unknown as GitHubApi;
    const output = await searchReposTool.handler(
      { query: "rust" },
      { client, config: makeConfig(), authFingerprint: "abc" },
    );
    expect(declaredFields(searchReposTool.description).sort(), searchReposTool.name).toEqual(
      Object.keys(output).sort(),
    );
  });

  it("declares exactly the github_tree handler's fields", async () => {
    const client = {
      api: vi.fn(),
      apiRaw: vi.fn(async () => ({
        bytes: new TextEncoder().encode(
          JSON.stringify({
            sha: "abc",
            truncated: false,
            tree: [{ path: "README.md", mode: "100644", type: "blob", size: 12, sha: "f1" }],
          }),
        ),
        headers: new Headers(),
        status: 200,
        contentType: "application/json",
      })),
      raw: vi.fn(),
    } as unknown as GitHubApi;
    const output = await treeTool.handler(
      { repo: "octocat/Hello-World", ref: "main" },
      { client, config: makeConfig(), authFingerprint: "abc" },
    );
    expect(declaredFields(treeTool.description).sort(), treeTool.name).toEqual(
      Object.keys(output).sort(),
    );
  });

  it("mentions the tree empty-filter hint in the tool description", () => {
    const tree = allTools.find((tool) => tool.name === "github_tree")!;
    expect(tree.description).toContain(
      "a filter that matches zero entries adds a hint to drop or widen it",
    );
  });

  it("documents the repo-scoped issue contract and keeps the code index-lag warning", () => {
    const issues = allTools.find((tool) => tool.name === "github_search_issues")!;
    expect(declaredFields(issues.description), issues.name).toEqual(
      expect.arrayContaining(["total_count", "repo_scoped", "filtered_count"]),
    );
    expect(issues.description).toContain("created_at");
    expect(issues.description).toContain("total_count null");
    expect(issues.description).toContain("Free text and other qualifiers are rejected for repo: queries");

    const code = allTools.find((tool) => tool.name === "github_search_code")!;
    expect(code.description).toContain("repo: and path: qualifiers are parsed from query");
    expect(code.description).toContain("index lags fresh pushes");
    expect(code.description).toContain("cross-check with github_file_grep or github_file");
  });

  it("states the doctor call cost with opt-in identity", () => {
    const doctor = allTools.find((tool) => tool.name === "github_doctor")!;
    expect(doctor.description).toContain("Costs 1 core call, or 2 with opt-in identity.");
    expect(doctor.description).not.toContain("Costs 1 core call.");
  });

  it("documents the batch activity cost and abandoned-request behavior", () => {
    const tool = allTools.find((item) => item.name === "github_batch_activity")!;
    expect(declaredFields(tool.description)).toEqual([
      "window_days", "top_n", "generated_at", "items", "meta",
    ]);
    expect(tool.description).toContain("core endpoints only");
    expect(tool.description).toContain("search quota untouched");
    expect(tool.description).toContain("result is discarded");
    expect(tool.description).toContain("four to seven core GETs");
    expect(tool.description).toContain("25-second per-repo timeout");
  });

  it("states that GitHub's labels endpoint has no issue counts", () => {
    const labels = allTools.find((tool) => tool.name === "github_labels")!;
    expect(labels.description).toContain("does not supply issue counts");
  });
});
