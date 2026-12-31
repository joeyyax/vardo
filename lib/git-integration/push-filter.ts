// Decides whether a push changed anything an app deploys for. Anything unknown deploys.

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { apps, deployments } from "@/lib/db/schema";
import { recordActivity } from "@/lib/activity";
import { logger } from "@/lib/logger";
import { matchesDeployPath } from "./deploy-paths";
import { changedPaths, type RemoteApp } from "./remote-head";

const log = logger.child("push-filter");

export const PATHS_UNCHANGED = "nothing in its deploy paths changed";

export type FilteredApp = Omit<RemoteApp, "gitUrl"> & { id: string; name: string; gitUrl: string | null; deployPaths: string[] };

/** The commit of the newest successful deploy in the scope a push deploys to. */
async function lastDeployedSha(appId: string): Promise<string | null> {
  const row = await db.query.deployments.findFirst({
    where: and(eq(deployments.scopeKey, appId), eq(deployments.status, "success")),
    orderBy: [desc(sql`coalesce(${deployments.finishedAt}, ${deployments.startedAt})`)],
    columns: { gitSha: true },
  });
  return row?.gitSha ?? null;
}

async function deployInFlight(appId: string): Promise<boolean> {
  const row = await db.query.deployments.findFirst({
    where: and(eq(deployments.scopeKey, appId), inArray(deployments.status, ["queued", "running"])),
    columns: { id: true },
  });
  return !!row;
}

/** Why a push leaves the app alone, recorded on its activity, or null when it deploys. */
export async function skipPush(
  app: FilteredApp,
  sha: string | undefined,
  trigger: "webhook" | "relay" | "poll",
): Promise<string | null> {
  if (app.deployPaths.length === 0 || !sha || !app.gitUrl) return null;
  try {
    const base = await lastDeployedSha(app.id);
    if (!base) return null;
    const changed = base === sha ? [] : await changedPaths({ ...app, gitUrl: app.gitUrl }, base, sha);
    if (changed.some((path) => app.deployPaths.some((pattern) => matchesDeployPath(pattern, path)))) return null;
    // A deploy in flight may ship files this push takes back out.
    if (await deployInFlight(app.id)) return null;
    // The poller leaves a skipped head alone.
    await db.update(apps).set({ gitPolledSha: sha }).where(eq(apps.id, app.id));
  } catch (err) {
    log.warn(`Couldn't tell what changed for ${app.name}; deploying:`, err);
    return null;
  }

  log.info(`Skipped ${sha.slice(0, 7)} for ${app.name}: ${PATHS_UNCHANGED}`);
  await recordActivity({
    organizationId: app.organizationId,
    appId: app.id,
    action: "deployment.skipped",
    metadata: { sha, reason: PATHS_UNCHANGED, trigger },
  }).catch((err) => log.warn(`Couldn't record the skipped push for ${app.name}:`, err));
  return PATHS_UNCHANGED;
}
