// changedPaths against a real git remote: renames, long lists, a force push and a commit the remote doesn't have.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The remote is a folder on disk.
vi.mock("@/lib/docker/validate", async (original) => ({
  ...(await original<typeof import("@/lib/docker/validate")>()),
  assertSafeGitUrl: vi.fn(),
}));
vi.mock("@/lib/docker/git-host", () => ({ assertGitHostAllowed: vi.fn(), GIT_NO_REDIRECT: ["-c", "http.followRedirects=false"] }));
vi.mock("@/lib/api/git-credentials", () => ({ openGitCredentials: () => null }));
vi.mock("@/lib/git-integration/org-installations", () => ({ orgInstallations: async () => [] }));
vi.mock("@/lib/git-integration/app", () => ({ getInstallationToken: vi.fn(), getRepoInstallationId: vi.fn() }));
vi.mock("@/lib/crypto/deploy-key", () => ({}));

const { changedPaths } = await import("@/lib/git-integration/remote-head");

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();

function commit(files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git("add", "-A");
  git("commit", "--quiet", "-m", "change");
  return git("rev-parse", "HEAD");
}

const app = () => ({ organizationId: "org-a", gitUrl: `file://${repo}`, gitCredentials: null, gitKeyId: null });

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "vardo-changed-paths-"));
  git("init", "--quiet", "-b", "main");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  git("config", "uploadpack.allowFilter", "true");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("changedPaths", () => {
  it("lists every path between two commits, however many pushes apart", async () => {
    const base = commit({ "apps/web/a.ts": "a", "docs/old name.md": "moved text\n" });
    commit({ "apps/web/a.ts": "b" });
    git("mv", "docs/old name.md", "docs/nëw.md");
    const head = commit(Object.fromEntries(Array.from({ length: 350 }, (_, i) => [`bulk/${i}.txt`, `${i}`])));

    const paths = await changedPaths(app(), base, head);
    expect(paths).toHaveLength(353);
    expect(paths).toEqual(expect.arrayContaining(["apps/web/a.ts", "docs/old name.md", "docs/nëw.md", "bulk/349.txt"]));
  });

  it("sees what a force push took out", async () => {
    const base = commit({ "keep.txt": "1" });
    const dropped = commit({ "apps/web/new.ts": "x" });
    git("reset", "--quiet", "--hard", base);
    const forced = commit({ "docs/a.md": "y" });

    expect((await changedPaths(app(), dropped, forced)).sort()).toEqual(["apps/web/new.ts", "docs/a.md"]);
  });

  it("throws when the remote doesn't have a commit", async () => {
    await expect(changedPaths(app(), "d".repeat(40), git("rev-parse", "HEAD"))).rejects.toThrow();
  });
});
