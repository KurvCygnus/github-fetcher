import { describe, expect, it } from "vitest";
import { cacheKey, readCachedTree } from "../../src/core/cache.js";
import { GithubError } from "../../src/core/errors.js";
import { encodePath, matchGlob, notFoundWithHint, parseRepo, rankPaths, truncateText } from "../../src/tools/util.js";
import { memoryCacheStore, seedCacheTree } from "../helpers.js";

describe("truncateText", () => {
  it("returns text unchanged within the byte budget", () => {
    expect(truncateText("hello", 5)).toEqual({ text: "hello", truncated: false });
  });

  it("clips ASCII exactly at the budget", () => {
    expect(truncateText("abcdef", 4)).toEqual({ text: "abcd", truncated: true });
  });

  it("counts multi-byte characters against the byte budget", () => {
    //* "héllo" is 6 UTF-8 bytes (é is 2); a 5-byte budget ends exactly after "héll".
    expect(truncateText("héllo", 6)).toEqual({ text: "héllo", truncated: false });
    expect(truncateText("héllo", 5)).toEqual({ text: "héll", truncated: true });
  });

  it("never splits a multi-byte code point at the clip boundary", () => {
    //* Budget 2 cuts inside é; the clip walks back to the last code-point boundary.
    expect(truncateText("héllo", 2)).toEqual({ text: "h", truncated: true });
    //* "中文" is 6 bytes (3 each); budgets 4 and 5 both land mid-文, keeping only 中.
    expect(truncateText("中文", 4)).toEqual({ text: "中", truncated: true });
    expect(truncateText("中文", 5)).toEqual({ text: "中", truncated: true });
    expect(truncateText("中文", 3)).toEqual({ text: "中", truncated: true });
  });

  it("walks back over a 4-byte lead at the clip boundary", () => {
    //* "a😀" is 5 bytes (a plus a 4-byte emoji); a 2-byte budget lands on the
    //* emoji's own lead byte, and the whole sequence is dropped, keeping "a".
    expect(truncateText("a😀", 2)).toEqual({ text: "a", truncated: true });
  });

  it("treats an empty budget as an empty string", () => {
    expect(truncateText("abc", 0)).toEqual({ text: "", truncated: true });
  });
});

//? The tree URL strings below are exactly what the handlers request: the plain
//* ref listing for the root, "ref:dir" for a path-scoped listing, and the root
//* listing with the recursive query a recursive github_tree call caches under.
const ROOT_URL = "https://api.github.com/repos/octocat/Hello-World/git/trees/main";
const SRC_URL = "https://api.github.com/repos/octocat/Hello-World/git/trees/main:src";
const ROOT_RECURSIVE_URL = `${ROOT_URL}?recursive=1`;

describe("readCachedTree", () => {
  it("returns the cached listing's entry paths without touching the network", async () => {
    const store = memoryCacheStore();
    await seedCacheTree(store, "abc", ROOT_URL, {
      sha: "abc",
      truncated: false,
      tree: [{ path: "README.md" }, { path: "src" }],
    });
    expect(await readCachedTree(store, cacheKey(ROOT_URL, "abc"))).toEqual(["README.md", "src"]);
  });

  it("returns null for a missing key or a body that is not a tree listing", async () => {
    const store = memoryCacheStore();
    expect(await readCachedTree(store, cacheKey(ROOT_URL, "abc"))).toBeNull();
    await seedCacheTree(store, "abc", ROOT_URL, { message: "Not Found" });
    expect(await readCachedTree(store, cacheKey(ROOT_URL, "abc"))).toBeNull();
  });
});

describe("rankPaths", () => {
  it("ranks an exact match first, then candidates by ascending edit distance", () => {
    const candidates = ["src/utils/format.ts", "src/index.ts", "src/util.ts", "docs/guide.md"];
    expect(rankPaths("src/util.ts", candidates, 5)).toEqual([
      "src/util.ts",
      "src/index.ts",
      "src/utils/format.ts",
      "docs/guide.md",
    ]);
  });

  it("keeps the original candidate order when distances tie", () => {
    const candidates = ["b.ts", "a.ts", "c.ts"];
    expect(rankPaths("zz.ts", candidates, 3)).toEqual(["b.ts", "a.ts", "c.ts"]);
  });

  it("subtracts the prefix bonus from candidates the query prefixes", () => {
    //? "utilxyz" sits farther raw (3 vs 2) yet wins through the floored bonus;
    //* without the bonus the plain-distance order would keep "utlx" first.
    const candidates = ["utlx", "utilxyz"];
    expect(rankPaths("util", candidates, 2)).toEqual(["utilxyz", "utlx"]);
  });

  it("caps the result at the limit", () => {
    const candidates = Array.from({ length: 12 }, (_, index) => `f${index}.ts`);
    expect(rankPaths("f1.ts", candidates, 5)).toEqual(["f1.ts", "f0.ts", "f2.ts", "f3.ts", "f4.ts"]);
  });

  it("returns fewer entries when candidates run out and handles an empty list", () => {
    expect(rankPaths("x.ts", ["x.ts"], 5)).toEqual(["x.ts"]);
    expect(rankPaths("x.ts", [], 5)).toEqual([]);
  });
});

describe("notFoundWithHint", () => {
  const base = { authFingerprint: "abc", owner: "octocat", name: "Hello-World", ref: "main" };
  const notFound = () => new GithubError("not_found", "Not Found", { status: 404 });

  it("passes non-404 and non-GithubError values through untouched", async () => {
    const rateLimited = new GithubError("rate_limited", "slow down");
    expect(
      await notFoundWithHint(rateLimited, { ...base, cache: undefined, path: "README.md" }),
    ).toBe(rateLimited);
    const plain = new Error("boom");
    expect(await notFoundWithHint(plain, { ...base, cache: undefined, path: "README.md" })).toBe(plain);
  });

  it("suggests checking the ref when the tree itself 404s at the ref", async () => {
    const result = (await notFoundWithHint(notFound(), {
      ...base,
      cache: undefined,
      path: undefined,
    })) as GithubError;
    expect(result.code).toBe("not_found");
    expect(result.message).toBe("Not Found");
    expect(result.details.hint).toBe("ref main not found; check the branch or tag name");
    expect(result.details.status).toBe(404);
    expect("suggestions" in result.details).toBe(false);
  });

  it("lists repo-root siblings from the cached ref listing", async () => {
    const store = memoryCacheStore();
    await seedCacheTree(store, "abc", ROOT_URL, {
      tree: [{ path: "README.md" }, { path: "src" }, { path: "docs" }],
    });
    const result = (await notFoundWithHint(notFound(), {
      ...base,
      cache: store,
      path: "gone.md",
    })) as GithubError;
    expect(result.details.hint).toBe(
      'path "gone.md" not found at ref main; entries in repo root: README.md, docs, src',
    );
    expect(result.details.suggestions).toEqual(["README.md", "docs", "src"]);
  });

  it("lists parent-directory siblings from the cached dir listing in both path spellings", async () => {
    //? Path-scoped listings may report paths relative to the directory or from
    //* the repo root; both must resolve to the same sibling names.
    const relative = memoryCacheStore();
    await seedCacheTree(relative, "abc", SRC_URL, {
      tree: [{ path: "index.ts" }, { path: "util.ts" }],
    });
    const fromRelative = (await notFoundWithHint(notFound(), {
      ...base,
      cache: relative,
      path: "src/missing.ts",
    })) as GithubError;
    expect(fromRelative.details.hint).toBe(
      'path "src/missing.ts" not found at ref main; entries in src: index.ts, util.ts',
    );
    expect(fromRelative.details.suggestions).toEqual(["src/index.ts", "src/util.ts"]);

    const absolute = memoryCacheStore();
    await seedCacheTree(absolute, "abc", SRC_URL, {
      tree: [{ path: "src/index.ts" }, { path: "src/util.ts" }],
    });
    const fromAbsolute = (await notFoundWithHint(notFound(), {
      ...base,
      cache: absolute,
      path: "src/missing.ts",
    })) as GithubError;
    expect(fromAbsolute.details.hint).toBe(
      'path "src/missing.ts" not found at ref main; entries in src: index.ts, util.ts',
    );
    expect(fromAbsolute.details.suggestions).toEqual(["src/index.ts", "src/util.ts"]);
  });

  it("falls back to the root listing when the parent dir is not cached", async () => {
    const store = memoryCacheStore();
    await seedCacheTree(store, "abc", ROOT_URL, {
      tree: [{ path: "src" }, { path: "README.md" }],
    });
    const result = (await notFoundWithHint(notFound(), {
      ...base,
      cache: store,
      path: "src/missing.ts",
    })) as GithubError;
    expect(result.details.hint).toBe(
      'path "src/missing.ts" not found at ref main; entries in repo root: src, README.md',
    );
    expect(result.details.suggestions).toEqual(["src", "README.md"]);
  });

  it("finds siblings from a cached recursive root listing when only it is seeded", async () => {
    //? A recursive github_tree call caches the root listing with ?recursive=1
    //* and that listing holds every path from the repo root, so a 404 hint must
    //* extract the dir's siblings from it even when no scoped listing is cached.
    const nested = memoryCacheStore();
    await seedCacheTree(nested, "abc", ROOT_RECURSIVE_URL, {
      tree: [{ path: "src/index.ts" }, { path: "src/util.ts" }, { path: "src/deep/nested.ts" }],
    });
    const fromNested = (await notFoundWithHint(notFound(), {
      ...base,
      cache: nested,
      path: "src/missing.ts",
    })) as GithubError;
    expect(fromNested.details.hint).toBe(
      'path "src/missing.ts" not found at ref main; entries in src: index.ts, util.ts',
    );
    expect(fromNested.details.suggestions).toEqual(["src/index.ts", "src/util.ts"]);

    const topLevel = memoryCacheStore();
    await seedCacheTree(topLevel, "abc", ROOT_RECURSIVE_URL, {
      tree: [{ path: "README.md" }, { path: "docs/guide.md" }, { path: "src" }],
    });
    const fromTopLevel = (await notFoundWithHint(notFound(), {
      ...base,
      cache: topLevel,
      path: "gone.md",
    })) as GithubError;
    expect(fromTopLevel.details.hint).toBe(
      'path "gone.md" not found at ref main; entries in repo root: README.md, src',
    );
    expect(fromTopLevel.details.suggestions).toEqual(["README.md", "src"]);
  });

  it("prefers the exact dir and root listings over the recursive variant", async () => {
    const withDir = memoryCacheStore();
    await seedCacheTree(withDir, "abc", SRC_URL, {
      tree: [{ path: "index.ts" }],
    });
    await seedCacheTree(withDir, "abc", ROOT_RECURSIVE_URL, {
      tree: [{ path: "src/other.ts" }],
    });
    const fromDir = (await notFoundWithHint(notFound(), {
      ...base,
      cache: withDir,
      path: "src/missing.ts",
    })) as GithubError;
    expect(fromDir.details.hint).toBe(
      'path "src/missing.ts" not found at ref main; entries in src: index.ts',
    );
    expect(fromDir.details.suggestions).toEqual(["src/index.ts"]);

    const withRoot = memoryCacheStore();
    await seedCacheTree(withRoot, "abc", ROOT_URL, {
      tree: [{ path: "README.md" }],
    });
    await seedCacheTree(withRoot, "abc", ROOT_RECURSIVE_URL, {
      tree: [{ path: "docs/guide.md" }],
    });
    const fromRoot = (await notFoundWithHint(notFound(), {
      ...base,
      cache: withRoot,
      path: "gone.md",
    })) as GithubError;
    expect(fromRoot.details.hint).toBe(
      'path "gone.md" not found at ref main; entries in repo root: README.md',
    );
    expect(fromRoot.details.suggestions).toEqual(["README.md"]);
  });

  it("returns the original error object when nothing relevant is cached", async () => {
    const error = notFound();
    const returned = (await notFoundWithHint(error, {
      ...base,
      cache: memoryCacheStore(),
      path: "gone.md",
    })) as GithubError;
    expect(returned).toBe(error);
    expect("suggestions" in returned.details).toBe(false);
  });

  it("caps the ranked sibling list at 5 names in both the hint and suggestions", async () => {
    const store = memoryCacheStore();
    await seedCacheTree(store, "abc", ROOT_URL, {
      tree: Array.from({ length: 12 }, (_, index) => ({ path: `f${index}` })),
    });
    const result = (await notFoundWithHint(notFound(), {
      ...base,
      cache: store,
      path: "gone.md",
    })) as GithubError;
    //? Every f-name sits at the same distance from "gone.md", so the stable
    //* tie-break keeps the cached order and the slice takes the first five.
    expect(result.details.hint).toBe(
      "path \"gone.md\" not found at ref main; entries in repo root: f0, f1, f2, f3, f4",
    );
    expect(result.details.suggestions).toEqual(["f0", "f1", "f2", "f3", "f4"]);
  });
});

//? toThrowError pins messages only; the helper captures the thrown error so a
//* test can pin code and details exactly.
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("parseRepo", () => {
  it("rejects a repo outside owner/name form with a guided hint", () => {
    const guided = thrownBy(() => parseRepo("no-slash")) as GithubError;
    expect(guided).toBeInstanceOf(GithubError);
    expect(guided.code).toBe("invalid_params");
    expect(guided.message).toBe("repo must be owner/name");
    expect(guided.details.hint).toBe("repo must be in owner/name form, e.g. facebook/react.");
    expect((guided as unknown as { hint: string }).hint).toBe(
      "repo must be in owner/name form, e.g. facebook/react.",
    );
  });

  it("accepts an owner/name pair", () => {
    expect(parseRepo("facebook/react")).toEqual({ owner: "facebook", name: "react" });
  });
});

describe("encodePath", () => {
  //? The tree tool normalizes only a whole "." or "./" path at its own level;
  //* encodePath stays strict so ".." and mixed dot segments keep rejecting.
  it("keeps rejecting ., ./ and .. segments", () => {
    expect(() => encodePath(".")).toThrow();
    expect(() => encodePath("./")).toThrow();
    expect(() => encodePath("..")).toThrow();
    expect(() => encodePath("src/../x")).toThrow();
  });

  it("rejects dot segments with a guided hint", () => {
    const guided = thrownBy(() => encodePath("src/../x")) as GithubError;
    expect(guided).toBeInstanceOf(GithubError);
    expect(guided.code).toBe("invalid_params");
    expect(guided.message).toBe("path must not contain empty, . or .. segments");
    expect(guided.details.hint).toBe(
      "path segments reject ., .., backslashes, and raw fragments; URL-encode special characters.",
    );
    expect((guided as unknown as { hint: string }).hint).toBe(
      "path segments reject ., .., backslashes, and raw fragments; URL-encode special characters.",
    );
  });
});

describe("matchGlob", () => {
  it("matches across segments with ** and within one segment with *", () => {
    expect(matchGlob("src/deep/nested.ts", "**/nested.ts")).toBe(true);
    expect(matchGlob("src/index.ts", "src/*.ts")).toBe(true);
    //? A * is a within-segment wildcard, so it cannot swallow the slash in a
    //* nested path; ** is the token that crosses directory boundaries.
    expect(matchGlob("src/deep/x.ts", "src/*.ts")).toBe(false);
    expect(matchGlob("src/README.md", "*")).toBe(false);
  });

  it("escapes every regex metacharacter in the pattern as a literal", () => {
    expect(matchGlob("src/(a)/x.ts", "src/(a)/*.ts")).toBe(true);
    //? ? is the only single-character token; a literal + in the pattern stays
    //* a literal + rather than a regex quantifier.
    expect(matchGlob("src/a+b.c", "src/a?b.c")).toBe(true);
    //? An unbalanced regex metacharacter must filter to zero matches, never
    //* throw while building the RegExp.
    expect(matchGlob("plain", "[bad")).toBe(false);
  });

  it("matches exactly one character with ?", () => {
    expect(matchGlob("src/a/b.c", "src/?/b.c")).toBe(true);
    expect(matchGlob("src/ab/b.c", "src/?/b.c")).toBe(false);
  });

  it("normalizes leading and trailing slashes on the path", () => {
    expect(matchGlob("/src/index.ts/", "src/*.ts")).toBe(true);
  });

  it("matches root-level and nested paths with **/*.md", () => {
    //* A leading **/ must contribute zero segments, so a repo-root README.md
    //* matches the documented **/*.md example.
    expect(matchGlob("README.md", "**/*.md")).toBe(true);
    expect(matchGlob("src/a.md", "**/*.md")).toBe(true);
    expect(matchGlob("src/a.txt", "**/*.md")).toBe(false);
  });

  it("treats segment-initial **/ as zero-or-more segments", () => {
    expect(matchGlob("src/x", "**/x/")).toBe(true);
    expect(matchGlob("x", "**/x")).toBe(true);
    expect(matchGlob("src/deep/x", "**/x")).toBe(true);
  });

  it("treats trailing /** as zero-or-more descendants", () => {
    expect(matchGlob("x/a", "x/**")).toBe(true);
    expect(matchGlob("x", "x/**")).toBe(true);
    expect(matchGlob("dev-overlay/a/b", "**/dev-overlay/**")).toBe(true);
    expect(matchGlob("dev-overlay", "**/dev-overlay/**")).toBe(true);
  });

  it("normalizes leading and trailing slashes on the pattern", () => {
    expect(matchGlob("src/index.ts", "/src/*.ts")).toBe(true);
    expect(matchGlob("src/index.ts", "/src/*.ts/")).toBe(true);
  });
});
