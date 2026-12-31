// A push deploys an app when its deploy paths changed since the last successful deploy, or when that can't be told.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const DEPLOYED = "a".repeat(40);
const PUSHED = "b".repeat(40);

const { state, changedPaths, recordActivity, updates } = vi.hoisted(() => ({
  state: { deployed: null as { gitSha: string | null } | null, inFlight: false },
  changedPaths: vi.fn(),
  recordActivity: vi.fn(),
  updates: [] as Record<string, unknown>[],
}));
const dialect = new PgDialect();

vi.mock("@/lib/logger", async () => (await import("@/tests/helpers/mocks")).loggerModule());
vi.mock("@/lib/activity", () => ({ recordActivity }));
vi.mock("@/lib/git-integration/remote-head", () => ({ changedPaths }));
vi.mock("@/lib/db", () => ({
  db: {
    query: {
      deployments: {
        findFirst: async ({ where }: { where: SQL }) =>
          dialect.sqlToQuery(where).params.includes("success") ? (state.deployed ?? undefined) : state.inFlight ? { id: "d1" } : undefined,
      },
    },
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => void updates.push(values) }) }),
  },
}));

const { skipPush, PATHS_UNCHANGED } = await import("@/lib/git-integration/push-filter");

const app = {
  id: "app-1",
  name: "web",
  organizationId: "org-a",
  gitUrl: "https://github.com/acme/mono.git",
  gitCredentials: null,
  gitKeyId: null,
  deployPaths: ["apps/web/**", "pnpm-lock.yaml"],
};

beforeEach(() => {
  state.deployed = { gitSha: DEPLOYED };
  state.inFlight = false;
  updates.length = 0;
  changedPaths.mockReset();
  changedPaths.mockResolvedValue(["docs/guide.md"]);
  recordActivity.mockReset();
  recordActivity.mockResolvedValue(undefined);
});

describe("skipPush", () => {
  it("skips a push outside the paths and records why", async () => {
    expect(await skipPush(app, PUSHED, "webhook")).toBe(PATHS_UNCHANGED);
    expect(recordActivity).toHaveBeenCalledWith({
      organizationId: "org-a",
      appId: "app-1",
      action: "deployment.skipped",
      metadata: { sha: PUSHED, reason: PATHS_UNCHANGED, trigger: "webhook" },
    });
    // The poller won't pick the same head up again.
    expect(updates).toEqual([{ gitPolledSha: PUSHED }]);
  });

  it("compares with the last successful deploy, so a skipped or failed push still counts", async () => {
    changedPaths.mockResolvedValue(["docs/guide.md", "apps/web/page.tsx"]);
    expect(await skipPush(app, PUSHED, "webhook")).toBeNull();
    expect(changedPaths).toHaveBeenCalledWith(expect.objectContaining({ id: "app-1" }), DEPLOYED, PUSHED);
    expect(recordActivity).not.toHaveBeenCalled();
  });

  it("deploys every push with an empty list, without comparing", async () => {
    expect(await skipPush({ ...app, deployPaths: [] }, PUSHED, "webhook")).toBeNull();
    expect(changedPaths).not.toHaveBeenCalled();
  });

  it.each([
    ["there's no successful deploy", () => (state.deployed = null)],
    ["the last deploy has no commit", () => (state.deployed = { gitSha: null })],
    ["the commits can't be compared", () => changedPaths.mockRejectedValue(new Error("not our ref"))],
    ["a deploy is queued or running", () => (state.inFlight = true)],
  ])("deploys when %s", async (_label, arrange) => {
    arrange();
    expect(await skipPush(app, PUSHED, "webhook")).toBeNull();
    expect(recordActivity).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it("deploys a push that names no commit", async () => {
    expect(await skipPush(app, undefined, "webhook")).toBeNull();
  });

  it("still skips when the activity can't be written", async () => {
    recordActivity.mockRejectedValue(new Error("db down"));
    expect(await skipPush(app, PUSHED, "relay")).toBe(PATHS_UNCHANGED);
  });
});
