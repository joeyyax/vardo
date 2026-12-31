// Manual, API and MCP deploys and rollbacks run whatever the app's deploy paths say.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { dbMock } from "@/tests/helpers/db";
import { captureTools, plainContext } from "@/tests/helpers/mcp-tools";
import { jsonRequest, routeCtx } from "@/tests/helpers/request";

const { enqueueDeploy, skipPush } = vi.hoisted(() => ({ enqueueDeploy: vi.fn(), skipPush: vi.fn() }));

vi.mock("@/lib/db", async () => (await import("@/tests/helpers/db")).dbModule());
vi.mock("@/lib/deploy/queue", () => ({ enqueueDeploy }));
vi.mock("@/lib/git-integration/push-filter", () => ({ skipPush }));
vi.mock("@/lib/api/rate-limit", () => ({ slidingWindowRateLimit: async () => ({ limited: false }) }));
vi.mock("@/lib/api/with-rate-limit", async () => (await import("@/tests/helpers/mocks")).withRateLimitModule());
vi.mock("@/lib/api/verify-access", () => ({
  verifyOrgAccess: async () => ({ membership: { role: "owner" }, session: { user: { id: "u1" } } }),
}));

const deployRoute = await import("@/app/api/v1/organizations/[orgId]/apps/[appId]/deploy/route");
const rollbackRoute = await import("@/app/api/v1/organizations/[orgId]/apps/[appId]/rollback/route");
const { registerDeployApp } = await import("@/lib/mcp/tools/deploy-app");
const { registerRollbackApp } = await import("@/lib/mcp/tools/rollback-app");

const ctx = routeCtx({ orgId: "org-1", appId: "a1" });
const url = "/api/v1/organizations/org-1/apps/a1";

beforeEach(() => {
  dbMock.reset();
  enqueueDeploy.mockReset();
  enqueueDeploy.mockResolvedValue({ id: "d-new", scopeKey: "a1", superseded: [], cancelRequested: [] });
  skipPush.mockReset();
  skipPush.mockResolvedValue("nothing in its deploy paths changed");
  dbMock.query.apps.findFirst.mockResolvedValue({
    id: "a1",
    name: "web",
    organizationId: "org-1",
    projectId: null,
    isSystemManaged: false,
    deployPaths: ["apps/web/**"],
  });
  dbMock.query.memberships.findFirst.mockResolvedValue({ role: "owner" });
  dbMock.query.environments.findFirst.mockResolvedValue({ id: "e1", type: "production" });
  dbMock.query.deployments.findFirst.mockResolvedValue({ id: "d-old", appId: "a1", status: "success", gitSha: "a".repeat(40), environmentId: null, configSnapshot: {} });
});

describe("explicit deploys ignore deploy paths", () => {
  it.each([
    ["the deploy route", "manual", () => deployRoute.POST(jsonRequest("POST", `${url}/deploy`, { body: {} }), ctx)],
    ["the rollback route", "rollback", () => rollbackRoute.POST(jsonRequest("POST", `${url}/rollback`, { body: { deploymentId: "d-old" } }), ctx)],
    ["vardo_deploy_app", "api", () => captureTools(registerDeployApp, plainContext).get("vardo_deploy_app")!({ appId: "a1" })],
    ["vardo_rollback_app", "rollback", () => captureTools(registerRollbackApp, plainContext).get("vardo_rollback_app")!({ appId: "a1", deploymentId: "d-old" })],
  ])("%s queues the deploy", async (_label, trigger, run) => {
    await run();
    expect(enqueueDeploy).toHaveBeenCalledWith(expect.objectContaining({ appId: "a1", trigger }));
    expect(skipPush).not.toHaveBeenCalled();
  });
});
