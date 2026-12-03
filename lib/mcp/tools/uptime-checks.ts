import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { and, eq, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { apps, uptimeMonitors } from "@/lib/db/schema";
import * as service from "@/lib/uptime/service";
import { UptimeInputError } from "@/lib/uptime/errors";
import { createMonitorSchema, updateMonitorSchema, type MonitorDetail, type MonitorSummary, type Scope } from "@/lib/uptime/types";
import type { McpAuthContext } from "../auth";
import { accessDenied, accessibleOrgIds, canAccessOrg, resolveAppOrg, resolveTargetOrg } from "../scope";
import { failure, iso, text } from "./result";

const statusRange = z.object({ min: z.number().int(), max: z.number().int() });

const checkFields = {
  name: z.string().optional().describe("Display name; defaults to the URL's host"),
  url: z.string().optional().describe("HTTP checks: the http or https URL to request, e.g. https://truck.yax.me/healthz"),
  method: z.enum(["GET", "HEAD", "POST"]).optional().describe("HTTP checks: method (default GET)"),
  expectedStatus: z
    .union([z.number().int(), statusRange])
    .optional()
    .describe("HTTP checks: status that counts as up, a code like 200 or an inclusive range like {min:200,max:299} (default 200-399)"),
  timeoutMs: z.number().int().optional().describe("HTTP checks: timeout in ms, 1000-60000 (default 10000)"),
  keyword: z.string().optional().describe("HTTP checks: text the response body must contain"),
  host: z.string().optional().describe("TCP and TLS checks: hostname or address"),
  port: z.number().int().optional().describe("TCP and TLS checks: port (TLS defaults to 443)"),
  warnDays: z.number().int().optional().describe("TLS checks: days before certificate expiry to warn (default 14)"),
  intervalSec: z.union([z.literal(30), z.literal(60), z.literal(300)]).optional().describe("Seconds between checks: 30, 60 or 300 (default 60)"),
  headers: z
    .array(z.object({ name: z.string(), value: z.string().optional() }))
    .optional()
    .describe("HTTP checks: request headers, stored encrypted and never returned. On update the list replaces the old one; omit a value to keep the stored one."),
  shareHeaders: z.boolean().optional().describe("Linked instances get the headers and check this monitor too"),
};

/** A bare status code becomes a one-code range. */
function normalize<T extends { expectedStatus?: number | { min: number; max: number } }>(input: T) {
  const { expectedStatus, ...rest } = input;
  if (expectedStatus === undefined) return rest;
  return { ...rest, expectedStatus: typeof expectedStatus === "number" ? { min: expectedStatus, max: expectedStatus } : expectedStatus };
}

/** Drops undefined keys so the update only touches what the caller passed. */
const defined = (obj: Record<string, unknown>) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

const at = (ms: number | null) => (ms === null ? null : iso(new Date(ms)));

function summary(m: MonitorSummary) {
  return {
    id: m.id,
    name: m.name,
    target: m.target,
    check: m.check,
    intervalSec: m.intervalSec,
    enabled: m.enabled,
    muted: m.muted,
    source: m.source,
    appId: m.appId,
    appName: m.appName,
    state: m.state,
    downSince: at(m.downSince),
    uptime30d: m.uptime30,
    latencyMs: m.latencyMs,
    lastCheckedAt: at(m.lastCheckedAt),
    headers: m.headers,
    maintenance: m.maintenance.map((w) => ({ start: at(w.start), end: at(w.end) })),
    ...(m.review && { review: m.review }),
    ...(m.domainRemoved && { domainRemoved: true }),
    createdAt: at(m.createdAt),
  };
}

function detail(m: MonitorDetail) {
  return {
    ...summary(m),
    uptime24h: m.uptime24h,
    uptime90d: m.uptime90d,
    medianLatency24hMs: m.medianLatency24h,
    vantages: m.vantages.map((v) => ({
      name: v.name,
      kind: v.kind,
      state: v.state,
      lastResult: v.lastResult && { ...v.lastResult, at: at(v.lastResult.at) },
    })),
    outages: m.outages.slice(0, 10).map((o) => ({ start: at(o.start), end: at(o.end), durationMs: o.durationMs, incidentId: o.incidentId })),
    alertChannels: m.muted ? [] : m.channels,
  };
}

/** The org a monitor belongs to. Instance-wide monitors have none and stay with the admin API. */
async function monitorOrg(id: string): Promise<string | null> {
  const row = await db.query.uptimeMonitors.findFirst({ where: eq(uptimeMonitors.id, id), columns: { organizationId: true } });
  return row?.organizationId ?? null;
}

/** Runs a write, answering a rejected input the way the API's 400 does. */
async function guarded<T>(run: () => Promise<T>): Promise<T | ReturnType<typeof failure>> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof UptimeInputError) return failure(err.message);
    throw err;
  }
}

const invalid = (error: z.ZodError) => failure(error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));

export function registerUptimeCheckTools(server: McpServer, context: McpAuthContext) {
  server.tool(
    "vardo_list_uptime_checks",
    "List uptime checks (monitors) with state (up, down, degraded, review, stopped), 30-day uptime, latency and last check. Includes automatic checks Vardo adds for app domains and manual ones. Pass appId for one app's checks, or checkId for one check with 24h/90d uptime, per-vantage results, recent outages, the channels its alerts go to and its newest raw results.",
    {
      appId: z.string().optional().describe("Only this app's checks, its compose services included"),
      organizationId: z.string().optional().describe("Only this organization"),
      checkId: z.string().optional().describe("One check, in detail"),
      results: z.number().int().min(0).max(100).default(10).describe("Raw results to include with checkId, newest first"),
    },
    async ({ appId, organizationId, checkId, results }) => {
      if (checkId) {
        const orgId = await monitorOrg(checkId);
        if (!orgId || !(await canAccessOrg(context, orgId, "org.view"))) return accessDenied("Uptime check");
        const scope: Scope = { kind: "org", orgId };
        const [monitor, recent] = await Promise.all([service.getMonitor(scope, checkId), results > 0 ? service.recentResults(scope, checkId, results) : []]);
        if (!monitor) return accessDenied("Uptime check");
        return text({ check: detail(monitor), results: (recent ?? []).map((r) => ({ ...r, at: at(r.at) })) });
      }

      if (appId) {
        const orgId = await resolveAppOrg(context, appId, "org.view");
        if (!orgId) return accessDenied("App");
        const stack = await db
          .select({ id: apps.id })
          .from(apps)
          .where(and(eq(apps.organizationId, orgId), or(eq(apps.id, appId), eq(apps.parentAppId, appId))));
        const ids = new Set(stack.map((a) => a.id));
        const monitors = await service.listMonitors({ kind: "org", orgId });
        return text({ checks: monitors.filter((m) => m.appId && ids.has(m.appId)).map(summary) });
      }

      const reachable = await accessibleOrgIds(context, "org.view");
      const orgIds = organizationId ? reachable.filter((id) => id === organizationId) : reachable;
      if (organizationId && orgIds.length === 0) return accessDenied("Organization");
      const lists = await Promise.all(orgIds.map(async (orgId) => (await service.listMonitors({ kind: "org", orgId })).map((m) => ({ organizationId: orgId, ...summary(m) }))));
      return text({ checks: lists.flat() });
    }
  );

  server.tool(
    "vardo_create_uptime_check",
    "Create a manual uptime check: HTTP (url), TCP (host, port) or TLS certificate expiry (host). Pass appId to show it on that app's page, and domainId to link it to one of the app's domains. Alerts go to the org's notification channels subscribed to system.service-down (or to every event); the result lists them as alertChannels. Private, loopback and mesh addresses are refused.",
    {
      organizationId: z.string().optional().describe("Org for a check with no app; defaults to the token's org"),
      appId: z.string().optional().describe("App the check belongs to"),
      domainId: z.string().optional().describe("One of the app's domains to link the check to"),
      type: z.enum(["http", "tcp", "tls"]).default("http").describe("Check type"),
      ...checkFields,
    },
    async ({ organizationId, ...input }) => {
      const orgId = input.appId ? await resolveAppOrg(context, input.appId, "uptime.manage") : await resolveTargetOrg(context, organizationId, "uptime.manage");
      if (!orgId) return accessDenied(input.appId ? "App" : "Organization");

      const parsed = createMonitorSchema.safeParse(defined(normalize(input)));
      if (!parsed.success) return invalid(parsed.error);

      const scope: Scope = { kind: "org", orgId };
      return guarded(async () => {
        const monitor = await service.createMonitor(scope, parsed.data);
        return text({ check: summary(monitor), alertChannels: await service.channelNames(scope) });
      });
    }
  );

  server.tool(
    "vardo_update_uptime_check",
    "Change an uptime check. enabled false pauses it and true resumes it; muted true silences its alerts while downtime still counts. Automatic checks only take enabled, muted, maintenance, path and headers; their address follows the app's domain.",
    {
      checkId: z.string().describe("The uptime check ID"),
      type: z.enum(["http", "tcp", "tls"]).optional().describe("Change the check type"),
      ...checkFields,
      keyword: z.string().nullable().optional().describe("HTTP checks: text the response body must contain; null clears it"),
      enabled: z.boolean().optional().describe("false pauses the check, true resumes it"),
      muted: z.boolean().optional().describe("true silences alerts; downtime still counts toward uptime"),
      path: z.string().optional().describe("Automatic checks: the path under the domain, e.g. /healthz; empty checks the homepage"),
      maintenance: z
        .array(z.object({ start: z.string(), end: z.string() }))
        .optional()
        .describe("Maintenance windows that mute alerts, as ISO times. Replaces the list; [] clears it."),
    },
    async ({ checkId, maintenance, ...input }) => {
      const orgId = await monitorOrg(checkId);
      if (!orgId || !(await canAccessOrg(context, orgId, "uptime.manage"))) return accessDenied("Uptime check");

      const windows = maintenance?.map((w) => ({ start: Date.parse(w.start), end: Date.parse(w.end) }));
      if (windows?.some((w) => Number.isNaN(w.start) || Number.isNaN(w.end))) return failure("maintenance: use ISO times");
      const parsed = updateMonitorSchema.safeParse(defined({ ...normalize(input), maintenance: windows }));
      if (!parsed.success) return invalid(parsed.error);
      if (Object.keys(parsed.data).length === 0) return failure("Nothing to change");

      return guarded(async () => {
        const monitor = await service.updateMonitor({ kind: "org", orgId }, checkId, parsed.data);
        return monitor ? text({ check: summary(monitor) }) : accessDenied("Uptime check");
      });
    }
  );

  server.tool(
    "vardo_delete_uptime_check",
    "Delete a manual uptime check and its history. Automatic checks can't be deleted; pause them with vardo_update_uptime_check enabled false.",
    {
      checkId: z.string().describe("The uptime check ID"),
    },
    async ({ checkId }) => {
      const orgId = await monitorOrg(checkId);
      if (!orgId || !(await canAccessOrg(context, orgId, "uptime.manage"))) return accessDenied("Uptime check");

      const result = await service.deleteMonitor({ kind: "org", orgId }, checkId);
      if (result === "missing") return accessDenied("Uptime check");
      if (result === "auto") return failure("Automatic checks can only be turned off: pass enabled false to vardo_update_uptime_check");
      return text({ deleted: checkId });
    }
  );
}
