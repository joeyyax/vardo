// Patterns that name the files an app deploys for. `*` and `?` stay in one folder, `**` spans folders, the rest is literal.

import { z } from "zod";

/** Why a pattern can't be saved, or null when it can. */
export function deployPathProblem(pattern: string): string | null {
  const quoted = `"${pattern}"`;
  if (pattern.startsWith("!")) return `${quoted} can't start with !. List the paths that should deploy`;
  if (pattern.startsWith("/")) return `${quoted} can't start with /. Paths already start at the repo root`;
  if (pattern.includes("\\")) return `${quoted} has a backslash. Separate folders with /`;
  if (/[{}]/.test(pattern)) return `${quoted} has braces. Put each path on its own line`;
  if (pattern.replace(/\/$/, "").split("/").some((s) => s === "" || s === "." || s === "..")) {
    return `${quoted} isn't a path from the repo root`;
  }
  return null;
}

export const deployPathsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "A deploy path can't be blank")
      .max(200, "A deploy path can't be longer than 200 characters")
      .superRefine((pattern, ctx) => {
        const problem = pattern ? deployPathProblem(pattern) : null;
        if (problem) ctx.addIssue({ code: "custom", message: problem });
      }),
  )
  .max(100, "An app can have up to 100 deploy paths");

/** Wildcard match in linear space: `star` takes any run of items, `same` compares one. */
function wildcard(pattern: string[], input: string[], star: string, same: (p: string, i: string) => boolean): boolean {
  let p = 0;
  let i = 0;
  let starAt = -1;
  let resume = 0;
  while (i < input.length) {
    if (p < pattern.length && pattern[p] === star) {
      starAt = p++;
      resume = i;
    } else if (p < pattern.length && same(pattern[p], input[i])) {
      p++;
      i++;
    } else if (starAt >= 0) {
      p = starAt + 1;
      i = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === star) p++;
  return p === pattern.length;
}

const segmentMatches = (pattern: string, segment: string) =>
  wildcard([...pattern], [...segment], "*", (p, c) => p === "?" || p === c);

/** Whether a repo path matches a pattern. A plain path also covers everything under it. */
export function matchesDeployPath(pattern: string, path: string): boolean {
  const segments = pattern.replace(/\/$/, "").split("/");
  if (!/[*?]/.test(pattern) || pattern.endsWith("/")) segments.push("**");
  return wildcard(segments, path.split("/"), "**", segmentMatches);
}
