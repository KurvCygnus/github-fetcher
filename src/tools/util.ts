import { cacheKey, readCachedTree } from "../core/cache.js";
import type { CacheStore } from "../core/cache.js";
import { GithubError, guidedError } from "../core/errors.js";

//? noUncheckedIndexedAccess makes exec() capture groups string | undefined;
//? both groups are checked in one guard instead of asserting non-null.
export function parseRepo(repo: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repo);
  if (!match || match[1] === undefined || match[2] === undefined) {
    throw guidedError(
      "invalid_params",
      "repo must be owner/name",
      "repo must be in owner/name form, e.g. facebook/react.",
    );
  }
  return { owner: match[1], name: match[2] };
}

export function encodePath(path: string): string {
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === ".." || segment === "." || segment === "")) {
    throw guidedError(
      "invalid_params",
      "path must not contain empty, . or .. segments",
      "path segments reject ., .., backslashes, and raw fragments; URL-encode special characters.",
    );
  }
  return segments.map(encodeURIComponent).join("/");
}

export function githubQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text === "" ? "" : `?${text}`;
}

const HINT_SIBLING_LIMIT = 5;

//? How much the Levenshtein distance shrinks when the query prefixes the
//* candidate; floored at 0 so an exact match keeps its score of 0.
const PREFIX_BONUS = 2;

//? Classic two-row Levenshtein over the raw characters of both path strings;
//* comparisons are case-sensitive because ref paths are compared exactly as
//* the caller typed them.
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current.push(
        Math.min(
          (previous[j] as number) + 1,
          (current[j - 1] as number) + 1,
          (previous[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous[b.length] as number;
}

//? Ranks cached sibling paths against the query the caller typed: an exact
//* match first, then ascending edit distance with the prefix bonus applied,
//* and equal scores keep the candidate's original order. Array.prototype.sort
//* is stable on every supported Node version, so the tie-break needs no
//* explicit index. Candidates carry full paths and keep them in the result;
//* callers strip display prefixes if their prose needs bare names.
export function rankPaths(query: string, candidates: string[], limit: number): string[] {
  const scored = candidates.map((candidate) => {
    const raw = distance(query, candidate);
    const penalty = candidate.startsWith(query) ? Math.max(0, raw - PREFIX_BONUS) : raw;
    return { candidate, penalty };
  });
  scored.sort((left, right) => left.penalty - right.penalty);
  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.candidate);
}

//? Inputs for the 404 hint builder; path is the raw (pre-encode) tool input and
//* is undefined exactly when the failing request addressed the ref itself.
export interface NotFoundHintParams {
  cache: CacheStore | undefined;
  authFingerprint: string;
  owner: string;
  name: string;
  ref: string;
  path: string | undefined;
}

function treeCacheUrl(owner: string, name: string, treeish: string): string {
  return `https://api.github.com/repos/${owner}/${name}/git/trees/${treeish}`;
}

//? Direct children of dir from a stored listing. A path-scoped listing may
//* report paths relative to the directory or from the repo root, so a matching
//* prefix is stripped before the single-segment check; entries deeper than one
//* level never qualify.
function directChildren(paths: string[], dir: string | undefined): string[] {
  const prefix = dir === undefined ? "" : `${dir}/`;
  const names: string[] = [];
  for (const path of paths) {
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (!relative.includes("/")) names.push(relative);
  }
  return names;
}

//? Builds the path-miss hint from cached listings only. A nested path first
//* tries the parent directory's own listing (the same URL the tree tool caches
//* for that dir), falls back to the ref's root listing labeled "repo root",
//* and finally to that root listing's "?recursive=1" variant, which a recursive
//* github_tree call caches with every path in it; the same prefix strip
//* recovers the dir's sibling set from it. Siblings are ranked against the
//* basename the caller typed: the prose lists the closest bare names and the
//* structured suggestions carry the same ranking as full paths. Null means no
//* usable cache entry existed and the error stays undecorated.
async function buildPathHint(
  cache: CacheStore,
  authFingerprint: string,
  owner: string,
  name: string,
  ref: string,
  path: string,
): Promise<{ hint: string; suggestions: string[] } | null> {
  const separator = path.lastIndexOf("/");
  const dir = separator === -1 ? undefined : path.slice(0, separator);
  const basename = path.slice(separator + 1);
  let names: string[] | null = null;
  let label = "repo root";
  //? Set when the sibling names live inside a directory: suggestions must
  //* carry full paths then, while a root listing's names already are full paths.
  let dirPrefix: string | undefined;
  if (dir !== undefined) {
    const parentUrl = treeCacheUrl(owner, name, `${encodeURIComponent(ref)}:${encodePath(dir)}`);
    const parent = await readCachedTree(cache, cacheKey(parentUrl, authFingerprint));
    if (parent !== null) {
      const children = directChildren(parent, dir);
      if (children.length > 0) {
        names = children;
        label = dir;
        dirPrefix = dir;
      }
    }
  }
  const rootUrl = treeCacheUrl(owner, name, encodeURIComponent(ref));
  if (names === null) {
    const root = await readCachedTree(cache, cacheKey(rootUrl, authFingerprint));
    if (root !== null) {
      names = directChildren(root, undefined);
    }
  }
  //? Last resort before giving up: a recursive root listing holds every path
  //* from the repo root, so the prefix strip recovers the same sibling set the
  //* scoped listings hold; an empty extraction still counts as unusable.
  if (names === null) {
    const recursive = await readCachedTree(
      cache,
      cacheKey(`${rootUrl}?recursive=1`, authFingerprint),
    );
    if (recursive !== null) {
      const children = directChildren(recursive, dir);
      if (children.length > 0) {
        names = children;
        label = dir ?? "repo root";
        dirPrefix = dir;
      }
    }
  }
  if (names === null) return null;
  const prefix = dirPrefix;
  const fullPaths =
    prefix === undefined ? names : names.map((sibling) => `${prefix}/${sibling}`);
  const ranked = rankPaths(basename, fullPaths, HINT_SIBLING_LIMIT);
  //? The prose keeps bare sibling names (the label already names the dir);
  //* suggestions carry the ranked full paths as given by rankPaths.
  const proseNames = ranked.map((full) => full.slice(prefix === undefined ? 0 : prefix.length + 1));
  return {
    hint: `path "${path}" not found at ref ${ref}; entries in ${label}: ${proseNames.join(", ")}`,
    suggestions: ranked,
  };
}

//? 404 recovery for github_file and github_tree: decorate a not_found error
//* with a hint built from the LOCAL cache only, so no upstream call can be
//* triggered here. A ref-level miss (path undefined) carries the branch/tag
//* advice without any cache read and stays hint-only; a path miss lists the
//* ranked cached sibling names in the hint and adds suggestions. Everything
//* else - other codes, other error types, absent cache, cache miss, even a
//* hint-building failure - returns the original error object untouched.
export async function notFoundWithHint(error: unknown, params: NotFoundHintParams): Promise<unknown> {
  if (!(error instanceof GithubError) || error.code !== "not_found") return error;
  const { cache, authFingerprint, owner, name, ref, path } = params;
  if (path === undefined) {
    return new GithubError(error.code, error.message, {
      ...error.details,
      hint: `ref ${ref} not found; check the branch or tag name`,
    });
  }
  if (cache === undefined) return error;
  let built: { hint: string; suggestions: string[] } | null;
  try {
    built = await buildPathHint(cache, authFingerprint, owner, name, ref, path);
  } catch {
    return error;
  }
  if (built === null) return error;
  return new GithubError(error.code, error.message, {
    ...error.details,
    hint: built.hint,
    suggestions: built.suggestions,
  });
}

export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= max) return { text, truncated: false };
  return { text: clipToByteBudget(text, max), truncated: true };
}

//? decode() with fatal: true throws on invalid UTF-8; returning null instead
//? lets each caller word its own unsupported error (file vs readme wording).
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

//* GITHUB_MCP_MAX_FILE_BYTES and the per-call budgets promise bytes; the clip
//* walks back over UTF-8 continuation bytes so a code point is never split.
function clipToByteBudget(text: string, max: number): string {
  const clipped = Buffer.from(text, "utf8").subarray(0, max);
  let end = clipped.length;
  //? A budget can land exactly on a lead byte as well as inside a sequence, so
  //? any non-ASCII final byte starts the walk-back: the loop stops on the lead
  //? of the final sequence and the expected-length check trims an incomplete
  //? tail. Buffer.from always emits valid UTF-8, so that lead is always found.
  if (end > 0 && (clipped[end - 1] as number) >= 0x80) {
    let start = end - 1;
    while (start > 0 && isContinuation(clipped[start] as number)) start -= 1;
    const lead = clipped[start] as number;
    const expected = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (end - start < expected) end = start;
  }
  return clipped.subarray(0, end).toString("utf8");
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

//* A glob is caller-supplied text, so every regex metacharacter is escaped
//* before compilation; only **, * and ? keep their glob meaning.
//* Slashes are normalized on both sides so a pattern matches a repo-root-relative
//* path regardless of how the caller spelled the leading or trailing separator.
export function matchGlob(path: string, pattern: string): boolean {
  const source = path.replace(/^\/+|\/+$/g, "");
  const normalized = pattern.replace(/^\/+|\/+$/g, "");
  let expression = "^";
  let index = 0;
  while (index < normalized.length) {
    const char = normalized[index] as string;
    //* A run of two or more stars is a single ** token; collapsing the run keeps
    //* one cross-segment wildcard instead of stacking multiple .* quantifiers.
    if (char === "*" && normalized[index + 1] === "*") {
      while (normalized[index] === "*") index += 1;
      //* A ** on a segment boundary absorbs that boundary, so **/x and **/*.md
      //* also match a bare x or a repo-root README.md with zero leading segments.
      if (normalized[index] === "/") {
        expression += "(?:.*/)?";
        index += 1;
      } else {
        expression += ".*";
      }
      continue;
    }
    //* A trailing /** matches zero or more descendants, so x/** matches both x
    //* itself and x/a; the slash is folded into the optional group.
    if (char === "/" && /^\*{2,}$/.test(normalized.slice(index + 1))) {
      expression += "(?:/.*)?";
      index = normalized.length;
      continue;
    }
    //* A single star stays within one segment so "src/*.ts" cannot also match
    //* "src/deep/x.ts"; ? matches exactly one non-slash character.
    if (char === "*") {
      expression += "[^/]*";
      index += 1;
    } else if (char === "?") {
      expression += "[^/]";
      index += 1;
    } else {
      expression += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      index += 1;
    }
  }
  return new RegExp(`${expression}$`).test(source);
}
