import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { and, desc, eq, gte, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { alertHistory, apps } from "@/lib/db/schema";
import type { McpAuthContext } from "../auth";
import { accessDenied, accessibleOrgIds, orgFilter, orgLabels } from "../scope";
import { clampLimit, iso, limitArg, text } from "./result";

const UNIT_MS = { h: 60 * 60_000, d: 24 * 60 * 60_000 } as const;
const MAX_SINCE_MS = 90 * UNIT_MS.d;

/** "24h" or "7d" as ms, capped at 90 days. */
export function sinceMs(duration: string): number {
  const match = duration.match(/^(\d+)(h|d)$/);
  const ms = match ? Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS] : 7 * UNIT_MS.d;
  return Math.min(ms, MAX_SINCE_MS);
}

export function registerListAlerts(server: McpServer, context: McpAuthContext) {
  server.tool(
    "vardo_list_alerts",
    "List alerts Vardo fired, newest first, including ones that already cleared: unusual usage, new processes or ports, OOM kills, down apps and the like, with severity, title and fired and resolved times. vardo_list_attention shows only what's still open. Filter by appId, type or openOnly.",
    {
      appId: z.string().optional().describe("Only this app's alerts"),
      organizationId: z.string().optional().describe("Only this organization"),
      type: z.string().optional().describe("Only this alert type, e.g. app.anomaly, app.new-process, app.oom"),
      openOnly: z.boolean().default(false).describe("Only alerts that haven't resolved"),
      since: z.string().regex(/^\d+(h|d)$/).default("7d").describe("How far back, e.g. '24h' or '7d' (max 90d)"),
      limit: limitArg,
    },
    async ({ appId, organizationId, type, openOnly, since, limit }) => {
      const reachable = await accessibleOrgIds(context, "org.view");
      const orgIds = organizationId ? reachable.filter((id) => id === organizationId) : reachable;
      if (organizationId && orgIds.length === 0) return accessDenied("Organization");

      const from = new Date(Date.now() - sinceMs(since));
      const rows = await db
        .select({
          type: alertHistory.type,
          about: alertHistory.about,
          severity: alertHistory.severity,
          title: alertHistory.title,
          firedAt: alertHistory.firedAt,
          resolvedAt: alertHistory.resolvedAt,
          organizationId: alertHistory.organizationId,
          appId: apps.id,
          appName: apps.displayName,
        })
        .from(alertHistory)
        .leftJoin(apps, and(eq(apps.id, alertHistory.about), eq(apps.organizationId, alertHistory.organizationId)))
        .where(
          and(
            orgFilter(alertHistory.organizationId, orgIds),
            gte(alertHistory.firedAt, from),
            appId ? eq(alertHistory.about, appId) : undefined,
            type ? eq(alertHistory.type, type) : undefined,
            openOnly ? isNull(alertHistory.resolvedAt) : undefined,
          ),
        )
        .orderBy(desc(alertHistory.firedAt))
        .limit(clampLimit(limit));

      const labels = await orgLabels([...new Set(rows.map((r) => r.organizationId))]);
      return text({
        since: from.toISOString(),
        count: rows.length,
        alerts: rows.map((r) => ({
          type: r.type,
          severity: r.severity,
          title: r.title,
          app: r.appId ? { id: r.appId, name: r.appName } : null,
          about: r.appId ? undefined : r.about,
          organization: labels.get(r.organizationId) ?? { id: r.organizationId },
          firedAt: iso(r.firedAt),
          resolvedAt: iso(r.resolvedAt),
          open: r.resolvedAt === null,
        })),
      });
    },
  );
}
