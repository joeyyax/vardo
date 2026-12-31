// A push only deploys apps in orgs the delivering installation is linked to (#788).

import { NextRequest } from "next/server";
import { createHmac } from "crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, it, expect, vi, beforeEach } from "vitest";

const SECRET = "whsec";

const { enqueueDeploy, links, appRows, skipPush } = vi.hoisted(() => ({
  skipPush: vi.fn(),
  enqueueDeploy: vi.fn(),
  links: new Map<number, string[]>(),
  appRows: [] as { id: string; name: string; displayName: string; organizationId: string; gitUrl: string; gitBranch: string; autoDeploy: boolean; deployPaths: string[]; isSystemManaged: boolean }[],
}));

const dialect = new PgDialect();

vi.mock("@/lib/api/rate-limit", () => ({ rateLimit: async () => null }));
vi.mock("@/lib/api/require-plugin", () => ({ requirePlugin: async () => null }));
vi.mock("@/lib/system-settings", () => ({ getGitHubAppConfig: async () => ({ webhookSecret: SECRET }) }));
vi.mock("@/lib/deploy/queue", () => ({ enqueueDeploy }));
vi.mock("@/lib/git-integration/push-filter", () => ({ PATHS_UNCHANGED: "nothing in its deploy paths changed", skipPush }));
vi.mock("@/lib/docker/preview", () => ({ createPreview: vi.fn(), destroyPreview: vi.fn() }));
vi.mock("@/lib/docker/self-preview", () => ({
  getSystemManagedApp: vi.fn(),
  createVardoPreview: vi.fn(),
  destroyVardoPreview: vi.fn(),
}));
vi.mock("@/lib/config/features", () => ({ isFeatureEnabled: () => false, isFeatureEnabledAsync: async () => false }));
vi.mock("@/lib/git-integration/org-installations", () => ({
  orgsForInstallation: async (id: number) => links.get(id) ?? [],
}));
vi.mock("@/lib/db", () => ({
  db: {
    query: {
      apps: {
        // Applies the where clause's bound git URL and org ids; no org ids means every org.
        findMany: async ({ where }: { where: SQL }) => {
          const { params } = dialect.sqlToQuery(where);
          const orgIds = params.filter((p) => appRows.some((a) => a.organizationId === p));
          return appRows.filter(
            (a) => params.includes(a.gitUrl) && a.autoDeploy && (orgIds.length === 0 || orgIds.includes(a.organizationId)),
          );
        },
      },
    },
  },
}));

const { POST } = await import("@/app/api/v1/github/webhook/route");

function push(installationId: number | undefined, after = "abc1234", extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({
    ...extra,
    ref: "refs/heads/main",
    after,
    repository: { full_name: "acme/site" },
    pusher: { name: "dev" },
    ...(installationId !== undefined ? { installation: { id: installationId } } : {}),
  });
  const signature = "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
  return POST(
    new NextRequest("http://localhost/api/v1/github/webhook", {
      method: "POST",
      body,
      headers: { "x-github-event": "push", "x-hub-signature-256": signature },
    }),
  );
}

const app = (id: string, organizationId: string) => ({
  id,
  name: id,
  displayName: id,
  organizationId,
  gitUrl: "https://github.com/acme/site.git",
  gitBranch: "main",
  autoDeploy: true,
  deployPaths: [] as string[],
  isSystemManaged: false,
});

beforeEach(() => {
  skipPush.mockReset();
  skipPush.mockResolvedValue(null);
  enqueueDeploy.mockReset();
  enqueueDeploy.mockResolvedValue({ id: "d1", scopeKey: "vardo-site", superseded: [], cancelRequested: [] });
  links.clear();
  appRows.length = 0;
  appRows.push(app("ops-site", "org-ops"), app("vardo-site", "org-vardo"));
});

describe("push webhook scope", () => {
  it("deploys only the app in the org the installation is linked to", async () => {
    links.set(2, ["org-vardo"]);

    const res = await push(2);

    // Queued and answered at once; the deploy runs in its executor.
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ accepted: ["vardo-site"], deployments: [{ app: "vardo-site", deploymentId: "d1" }] });
    expect(enqueueDeploy).toHaveBeenCalledTimes(1);
    expect(enqueueDeploy).toHaveBeenCalledWith(expect.objectContaining({ appId: "vardo-site", trigger: "webhook" }));
  });

  it("pins the deploy to the pushed commit", async () => {
    links.set(2, ["org-vardo"]);
    const sha = "3bed1769abcdef0123456789abcdef0123456789";

    await push(2, sha);

    expect(enqueueDeploy).toHaveBeenCalledWith(expect.objectContaining({ appId: "vardo-site", gitSha: sha, pinIntent: "push" }));
  });

  it("deploys the apps a push touches and reports the ones it skips", async () => {
    links.set(2, ["org-vardo", "org-ops"]);
    skipPush.mockImplementation(async (a: { name: string }) => (a.name === "ops-site" ? "nothing in its deploy paths changed" : null));

    const body = await (await push(2)).json();

    expect(body.accepted).toEqual(["vardo-site"]);
    expect(body.skippedApps).toEqual([{ app: "ops-site", reason: "nothing in its deploy paths changed" }]);
    expect(enqueueDeploy).toHaveBeenCalledTimes(1);
  });

  it("deploys nothing when the push deleted the branch", async () => {
    links.set(2, ["org-vardo"]);

    const res = await push(2, "0000000000000000000000000000000000000000", { deleted: true });

    expect((await res.json()).skipped).toBe("branch deleted");
    expect(enqueueDeploy).not.toHaveBeenCalled();
  });

  it("deploys nothing for an all-zero after, as a relayed deletion carries it", async () => {
    links.set(2, ["org-vardo"]);

    const res = await push(2, "0000000000000000000000000000000000000000");

    expect((await res.json()).skipped).toBe("branch deleted");
    expect(enqueueDeploy).not.toHaveBeenCalled();
  });

  it.each(["abc1234", "not-a-sha"])("pins nothing for after=%s", async (after) => {
    links.set(2, ["org-vardo"]);

    await push(2, after);

    expect(enqueueDeploy).toHaveBeenCalledWith(expect.objectContaining({ gitSha: undefined }));
  });

  it("deploys nothing for an installation no org has linked", async () => {
    const res = await push(99);

    expect((await res.json()).skipped).toBe("installation not linked");
    expect(enqueueDeploy).not.toHaveBeenCalled();
  });

  it("deploys nothing without an installation in the payload", async () => {
    links.set(2, ["org-vardo"]);

    const res = await push(undefined);

    expect((await res.json()).skipped).toBe("no installation");
    expect(enqueueDeploy).not.toHaveBeenCalled();
  });
});
