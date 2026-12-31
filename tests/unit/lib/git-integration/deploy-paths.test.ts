// Deploy path patterns: what they match and which ones are refused.

import { describe, it, expect } from "vitest";
import { deployPathsSchema, matchesDeployPath } from "@/lib/git-integration/deploy-paths";

describe("matchesDeployPath", () => {
  it.each([
    ["apps/web/**", "apps/web/app/page.tsx"],
    ["apps/web/**", "apps/web/.env.example"],
    ["packages", "packages/ui/src/index.ts"],
    ["packages/", "packages/ui/src/index.ts"],
    ["pnpm-lock.yaml", "pnpm-lock.yaml"],
    ["*.json", "package.json"],
    ["**/package.json", "package.json"],
    ["**/package.json", "apps/web/package.json"],
    ["apps/*/Dockerfile", "apps/web/Dockerfile"],
    ["apps/**/*.ts", "apps/web/lib/a/b.ts"],
    ["captures/*.catalog.json", "captures/a.b.catalog.json"],
    ["v?/notes.md", "v2/notes.md"],
    ["app/(site)/[slug]/**", "app/(site)/[slug]/page.tsx"],
  ])("%s covers %s", (pattern, path) => {
    expect(matchesDeployPath(pattern, path)).toBe(true);
  });

  it.each([
    ["apps/web/**", "apps/website/page.tsx"],
    ["packages", "packages-old/index.ts"],
    ["packages", "apps/packages/index.ts"],
    ["*.json", "apps/web/package.json"],
    ["apps/*/Dockerfile", "apps/web/docker/Dockerfile"],
    ["docs/*", "docs/a/b.md"],
    ["a.c", "abc"],
  ])("%s leaves %s out", (pattern, path) => {
    expect(matchesDeployPath(pattern, path)).toBe(false);
  });

  it("answers at once for a pattern full of wildcards", () => {
    const started = performance.now();
    expect(matchesDeployPath(`${"*a".repeat(90)}b`, "a".repeat(4_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("deployPathsSchema", () => {
  it("accepts an empty list and trims patterns", () => {
    expect(deployPathsSchema.parse([])).toEqual([]);
    expect(deployPathsSchema.parse([" apps/web/** ", ".npmrc"])).toEqual(["apps/web/**", ".npmrc"]);
  });

  it.each([
    ["/apps/web", "can't start with /"],
    ["!docs/**", "can't start with !"],
    ["apps\\web", "backslash"],
    ["apps/{web,docs}/**", "braces"],
    ["../other/**", "isn't a path from the repo root"],
    ["./apps", "isn't a path from the repo root"],
    ["apps//web", "isn't a path from the repo root"],
    ["  ", "can't be blank"],
  ])("refuses %s and says why", (pattern, message) => {
    const result = deployPathsSchema.safeParse(["apps/web", pattern]);
    expect(result.error?.issues[0].message).toContain(message);
  });
});
