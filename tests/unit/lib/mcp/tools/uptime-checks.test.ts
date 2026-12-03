// vardo_list/create/update/delete_uptime_check: the dashboard's uptime service, under the token's scope.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { dbMock } from "@/tests/helpers/db";
import { UptimeInputError } from "@/lib/uptime/errors";

const { canAccessOrg, resolveTargetOrg, resolveAppOrg, service } = vi.hoisted(() => ({
  canAccessOrg: vi.fn(),
  resolveTargetOrg: vi.fn(),
  resolveAppOrg: vi.fn(),
  service: {
    listMonitors: vi.fn(),
    getMonitor: vi.fn(),
    recentResults: vi.fn(),
    createMonitor: vi.fn(),
    updateMonitor: vi.fn(),
    deleteMonitor: vi.fn(),
    channelNames: vi.fn(),
  },
}));

vi.mock("@/lib/db", async () => (await import("@/tests/helpers/db")).dbModule());
vi.mock("@/lib/uptime/service", () => service);
vi.mock("@/lib/mcp/scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp/scope")>()),
  canAccessOrg,
  resolveTargetOrg,
  resolveAppOrg,
  accessibleOrgIds: async () => ["o1"],
}));

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;

async function tools(): Promise<Record<string, Handler>> {
  const { registerUptimeCheckTools } = await import("@/lib/mcp/tools/uptime-checks");
  const found: Record<string, Handler> = {};
  const server = { tool: (name: string, _d: string, _s: unknown, fn: Handler) => void (found[name] = fn) };
  registerUptimeCheckTools(server as never, { userId: "u1", organizationId: "o1", crossOrg: false } as never);
  return found;
}

const body = (r: Result) => JSON.parse(r.content[0].text);

const monitor = (overrides: Record<string, unknown> = {}) => ({
  id: "mon_1",
  name: "truck.yax.me",
  target: "https://truck.yax.me/healthz",
  check: { type: "http", url: "https://truck.yax.me/healthz", expectedStatus: { min: 200, max: 200 }, timeoutMs: 10000 },
  intervalSec: 60,
  enabled: true,
  muted: false,
  source: "manual",
  appId: "a1",
  appName: "truck",
  state: "up",
  downSince: null,
  uptime30: 100,
  latencyMs: 42,
  lastCheckedAt: Date.UTC(2026, 11, 2),
  headers: [],
  maintenance: [],
  review: null,
  domainRemoved: false,
  createdAt: Date.UTC(2026, 11, 1),
  daily: [{ start: 0 }],
  bars: [{ start: 0 }],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.reset();
  canAccessOrg.mockResolvedValue(true);
  resolveTargetOrg.mockResolvedValue("o1");
  resolveAppOrg.mockResolvedValue("o1");
  dbMock.query.uptimeMonitors.findFirst.mockResolvedValue({ organizationId: "o1" });
  service.channelNames.mockResolvedValue(["Ops email"]);
});

describe("vardo_create_uptime_check", () => {
  const truck = { appId: "a1", type: "http", url: "https://truck.yax.me/healthz", expectedStatus: 200, intervalSec: 60 };

  it("creates an app's HTTP check through the uptime service", async () => {
    service.createMonitor.mockResolvedValue(monitor());
    const res = await (await tools()).vardo_create_uptime_check(truck);
    expect(res.isError).toBeUndefined();
    expect(resolveAppOrg).toHaveBeenCalledWith(expect.anything(), "a1", "uptime.manage");
    expect(service.createMonitor).toHaveBeenCalledWith(
      { kind: "org", orgId: "o1" },
      { appId: "a1", type: "http", url: "https://truck.yax.me/healthz", expectedStatus: { min: 200, max: 200 }, intervalSec: 60 }
    );
    const out = body(res);
    expect(out.check).toMatchObject({ id: "mon_1", state: "up", lastCheckedAt: "2026-12-02T00:00:00.000Z" });
    expect(out.check.bars).toBeUndefined();
    expect(out.alertChannels).toEqual(["Ops email"]);
  });

  it("refuses an app outside the token or below admin", async () => {
    resolveAppOrg.mockResolvedValue(null);
    expect((await (await tools()).vardo_create_uptime_check(truck)).isError).toBe(true);
    expect(service.createMonitor).not.toHaveBeenCalled();
  });

  it("rejects what the dashboard's schema rejects", async () => {
    const t = await tools();
    for (const bad of [{ url: "ftp://truck.yax.me" }, { intervalSec: 45 }, { timeoutMs: 500 }]) {
      const res = await t.vardo_create_uptime_check({ ...truck, ...bad });
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(service.createMonitor).not.toHaveBeenCalled();
  });

  it("answers the service's input errors as tool errors", async () => {
    service.createMonitor.mockRejectedValue(new UptimeInputError("That address isn't allowed for monitors: loopback."));
    const res = await (await tools()).vardo_create_uptime_check({ type: "http", url: "http://127.0.0.1/" });
    expect(res.isError).toBe(true);
    expect(body(res).error).toContain("isn't allowed");
    expect(resolveTargetOrg).toHaveBeenCalledWith(expect.anything(), undefined, "uptime.manage");
  });
});

describe("vardo_update_uptime_check", () => {
  it("pauses a check, passing only what changed", async () => {
    service.updateMonitor.mockResolvedValue(monitor({ enabled: false }));
    const res = await (await tools()).vardo_update_uptime_check({ checkId: "mon_1", enabled: false });
    expect(res.isError).toBeUndefined();
    expect(service.updateMonitor).toHaveBeenCalledWith({ kind: "org", orgId: "o1" }, "mon_1", { enabled: false });
    expect(canAccessOrg).toHaveBeenCalledWith(expect.anything(), "o1", "uptime.manage");
  });

  it("takes maintenance windows as ISO times", async () => {
    service.updateMonitor.mockResolvedValue(monitor());
    await (await tools()).vardo_update_uptime_check({ checkId: "mon_1", maintenance: [{ start: "2026-12-03T00:00:00Z", end: "2026-12-03T01:00:00Z" }] });
    expect(service.updateMonitor.mock.calls[0][2]).toEqual({ maintenance: [{ start: Date.UTC(2026, 11, 3), end: Date.UTC(2026, 11, 3, 1) }] });
  });

  it("refuses a check in an org the token can't manage", async () => {
    canAccessOrg.mockResolvedValue(false);
    expect((await (await tools()).vardo_update_uptime_check({ checkId: "mon_1", muted: true })).isError).toBe(true);
    expect(service.updateMonitor).not.toHaveBeenCalled();
  });

  it("refuses an instance-wide check", async () => {
    dbMock.query.uptimeMonitors.findFirst.mockResolvedValue({ organizationId: null });
    expect((await (await tools()).vardo_update_uptime_check({ checkId: "mon_1", muted: true })).isError).toBe(true);
    expect(service.updateMonitor).not.toHaveBeenCalled();
  });

  it("refuses an empty change", async () => {
    expect((await (await tools()).vardo_update_uptime_check({ checkId: "mon_1" })).isError).toBe(true);
  });
});

describe("vardo_delete_uptime_check", () => {
  it("deletes a manual check", async () => {
    service.deleteMonitor.mockResolvedValue("deleted");
    expect(body(await (await tools()).vardo_delete_uptime_check({ checkId: "mon_1" }))).toEqual({ deleted: "mon_1" });
  });

  it("points an automatic check at pausing instead", async () => {
    service.deleteMonitor.mockResolvedValue("auto");
    const res = await (await tools()).vardo_delete_uptime_check({ checkId: "mon_1" });
    expect(res.isError).toBe(true);
    expect(body(res).error).toContain("enabled false");
  });
});

describe("vardo_list_uptime_checks", () => {
  it("lists one app's checks, its compose services included", async () => {
    dbMock.selectOnce([{ id: "a1" }, { id: "a1-web" }]);
    service.listMonitors.mockResolvedValue([monitor(), monitor({ id: "mon_2", appId: "a1-web" }), monitor({ id: "mon_3", appId: "other" })]);
    const out = body(await (await tools()).vardo_list_uptime_checks({ appId: "a1" }));
    expect(out.checks.map((c: { id: string }) => c.id)).toEqual(["mon_1", "mon_2"]);
  });

  it("returns one check with its newest results", async () => {
    service.getMonitor.mockResolvedValue({
      ...monitor(),
      uptime24h: 100,
      uptime90d: 99.9,
      medianLatency24h: 40,
      vantages: [],
      outages: [],
      channels: ["Ops email"],
    });
    service.recentResults.mockResolvedValue([{ monitorId: "mon_1", vantageId: "local", path: "public", at: Date.UTC(2026, 11, 2), ok: true, latencyMs: 40, status: 200 }]);
    const out = body(await (await tools()).vardo_list_uptime_checks({ checkId: "mon_1", results: 5 }));
    expect(service.recentResults).toHaveBeenCalledWith({ kind: "org", orgId: "o1" }, "mon_1", 5);
    expect(out.check.alertChannels).toEqual(["Ops email"]);
    expect(out.results[0]).toMatchObject({ ok: true, status: 200, at: "2026-12-02T00:00:00.000Z" });
  });

  it("hides a check the token can't view", async () => {
    canAccessOrg.mockResolvedValue(false);
    expect((await (await tools()).vardo_list_uptime_checks({ checkId: "mon_1", results: 5 })).isError).toBe(true);
    expect(service.getMonitor).not.toHaveBeenCalled();
  });
});
