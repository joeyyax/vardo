// One phrase per action, read as "<actor> <phrase> <subject>".

import type { ActivityGroup, ActivityOutcome } from "./types";
import { actionLabel, asRecord } from "./taxonomy";
import { formatDuration } from "@/lib/metrics/format";

type Phrase = {
  /** Verb clause. Pluralized forms are chosen by the caller when count > 1. */
  text: string;
  /** True when the sentence is complete without naming a subject. */
  standalone?: boolean;
};

const PHRASES: Record<string, Phrase> = {
  "deployment.started": { text: "started deploying" },
  "deployment.succeeded": { text: "deployed" },
  "deployment.failed": { text: "failed to deploy" },
  "deployment.cancelled": { text: "cancelled the deploy of" },
  "deployment.skipped": { text: "skipped a push to" },
  "deployment.rolled_back": { text: "rolled back" },
  "deployment.post_deploy_incomplete": { text: "left post-deploy work unfinished on" },
  "deployment.instant_rollback": { text: "instantly rolled back" },
  "deployment.bumped": { text: "jumped the queue for" },
  "deployment.power-override": { text: "deployed on battery" },

  "app.created": { text: "created" },
  "app.updated": { text: "updated" },
  "app.deleted": { text: "deleted" },
  "app.adopted": { text: "adopted" },
  "app.imported": { text: "imported" },
  "app.image_updated": { text: "updated the image for" },
  "app.image_update_ignored": { text: "ignored image updates for" },
  "app.image_update_unignored": { text: "stopped ignoring image updates for" },
  "app.image_track_changed": { text: "changed which major version is followed for" },
  "app.restarted": { text: "restarted" },
  "app.stopped": { text: "stopped" },
  "app.started": { text: "started" },
  "app.parked": { text: "parked" },
  "app.unparked": { text: "unparked" },
  "app.crashed": { text: "detected a crash on" },
  "app.crash_looping": { text: "detected a crash loop on" },
  "app.recovered": { text: "confirmed recovery of" },
  "app.self_healed": { text: "restarted an unhealthy container on" },
  "app.memory_raised": { text: "raised the memory limit of" },
  "app.memory_lowered": { text: "lowered the memory limit of" },
  "app.memory_autotune_stopped": { text: "stopped auto-adjusting memory for" },
  "app.certs_exported": { text: "loaded new certificates into" },
  "app.certs_missing": { text: "timed out waiting for certificates on" },

  "app.terminal_opened": { text: "opened a terminal on" },
  "app.env_revealed": { text: "revealed env vars for" },

  "backup.downloaded": { text: "downloaded a backup of" },
  "backup.restore_started": { text: "started restoring a backup of" },
  "backup.import_started": { text: "started importing data into" },
  "backup.app_enrolled": { text: "turned on backups for" },
  "backup.app_unenrolled": { text: "turned off backups for" },
  "backup.app_inherited": { text: "reset the backup setting for" },

  "token.created": { text: "created an API token", standalone: true },
  "token.updated": { text: "changed an API token's scope", standalone: true },

  "mesh.mcp_forwarded": { text: "ran an MCP tool on a linked instance", standalone: true },
  "mesh.mcp_received": { text: "ran an MCP tool from a linked instance", standalone: true },
  "mesh.webhook_relayed": { text: "relayed a GitHub webhook to a linked instance", standalone: true },
  "mesh.webhook_relay_failed": { text: "couldn't relay a GitHub webhook to a linked instance", standalone: true },
  "mesh.webhook_relay_received": { text: "received a relayed GitHub webhook for" },
  "mesh.instance_signin_sent": { text: "signed in to a linked instance", standalone: true },
  "mesh.instance_signin_failed": { text: "couldn't sign in to a linked instance", standalone: true },
  "mesh.instance_signin_received": { text: "signed in from a linked instance", standalone: true },
  "app.github_feedback_failed": { text: "couldn't post deploy status to GitHub for" },
  "app.incident_resolved": { text: "saw an incident clear on" },
  "security.probe_ban": { text: "banned an address probing" },
  "security.probe_unban": { text: "lifted a probe ban on" },
  "security.probe_ban_permanent": { text: "made a probe ban permanent on" },
  "security.trap_triggered": { text: "saw a trap triggered on" },
  "security.canary_used": { text: "saw a decoy credential tried on" },
  "security.allowlist_added": { text: "allowed an address banned on" },
  "system.incident_resolved": { text: "saw an incident clear", standalone: true },
  "system.update_policy_changed": { text: "changed Vardo update settings", standalone: true },
  "system.rollout_started": { text: "started a Vardo instance rollout", standalone: true },
  "system.rollout_paused": { text: "paused a Vardo instance rollout", standalone: true },
  "system.rollout_completed": { text: "finished a Vardo instance rollout", standalone: true },
  "system.rollout_superseded": { text: "replaced an instance rollout with a newer release", standalone: true },
  "system.rollout_immediate": { text: "skipped the instance priority queue", standalone: true },
  "system.rollout_dismissed": { text: "dismissed a paused instance rollout", standalone: true },
  "system.rollout_retried": { text: "retried a Vardo instance rollout", standalone: true },
  "system.rollout_member_started": { text: "started updating" },
  "system.rollout_member_busy": { text: "saw an update wait on" },
  "system.rollout_member_verified": { text: "updated" },
  "system.rollout_member_skipped": { text: "skipped the update for" },
  "system.rollout_member_failed": { text: "couldn't update" },
  "system.rollout_member_unreachable": { text: "couldn't reach" },
  "system.traefik_memory_adjusted": { text: "raised Traefik's memory limit", standalone: true },
  "system.deep_clean_run": { text: "ran a deep clean", standalone: true },
  "system.routine_cleanup_run": { text: "ran routine cleanup", standalone: true },

  "volume.sync": { text: "synced volumes on" },
  "volume.drift_detected": { text: "detected volume drift on" },

  "deploy_key.created": { text: "added deploy key" },
  "deploy_key.deleted": { text: "removed deploy key" },
  "github_installation.linked": { text: "linked a GitHub installation", standalone: true },
  "github_installation.unlinked": { text: "unlinked a GitHub installation", standalone: true },
  "github_installation.permissions_approved": { text: "confirmed GitHub permissions approved", standalone: true },

  "org.env_revealed": { text: "revealed organization env vars", standalone: true },
  "build_secret.set": { text: "set build secret" },
  "build_secret.deleted": { text: "removed build secret" },
  "org.trusted_changed": {
    text: "changed organization trust settings",
    standalone: true,
  },
  "project.allow_bind_mounts.updated": {
    text: "changed the bind mount policy on project",
  },
  "project.allow_docker_socket.updated": {
    text: "changed the Docker socket policy on project",
  },

  "transfer.initiated": { text: "started transferring" },
  "transfer.accepted": { text: "accepted the transfer of" },
  "transfer.rejected": { text: "rejected the transfer of" },
  "transfer.cancelled": { text: "cancelled the transfer of" },
};

export function phraseFor(action: string): Phrase {
  return PHRASES[action] ?? { text: actionLabel(action).toLowerCase() };
}

export const OUTCOME_LABELS: Record<ActivityOutcome, string> = {
  success: "Succeeded",
  failure: "Failed",
  neutral: "Changed",
};

/** Status hue per outcome. Neutral rows stay unpainted. */
export const OUTCOME_TONE: Record<
  ActivityOutcome,
  "error" | "success" | "neutral"
> = {
  failure: "error",
  success: "success",
  neutral: "neutral",
};

const TRIGGER_ACRONYMS: Record<string, string> = { api: "API", mcp: "MCP" };

/** Acronyms keep their casing; everything else reads as written. */
function triggerLabel(trigger: string): string {
  return TRIGGER_ACRONYMS[trigger] ?? trigger;
}

/** Trailing facts for a single-event row: duration, what changed, what triggered it. */
export function detailsFor(group: ActivityGroup): string[] {
  if (!group.single) return [];
  const metadata = asRecord(group.single.metadata);
  const details: string[] = [];

  const duration = metadata.durationMs;
  if (typeof duration === "number") details.push(`in ${formatDuration(duration)}`);

  const incidentTitle = metadata.incidentId ? metadata.title : undefined;
  if (typeof incidentTitle === "string" && incidentTitle) details.push(incidentTitle);
  const openFor = metadata.openForMs;
  if (typeof openFor === "number") details.push(`open for ${formatDuration(openFor)}`);

  const trigger = metadata.trigger;
  if (typeof trigger === "string" && trigger) details.push(`via ${triggerLabel(trigger)}`);

  const tool = metadata.tool;
  if (typeof tool === "string" && tool) details.push(tool);

  const instance = metadata.instance;
  if (typeof instance === "string" && instance) details.push(`on ${instance}`);

  const changes = metadata.changes;
  if (Array.isArray(changes) && changes.length) {
    details.push(changes.slice(0, 4).join(", "));
  }

  const service = metadata.service;
  const to = metadata.to;
  if (typeof service === "string" && typeof to === "string") {
    details.push(`${service} → ${to}`);
  }

  const totalDrift = metadata.totalDrift;
  if (typeof totalDrift === "number") {
    details.push(`${totalDrift} file${totalDrift === 1 ? "" : "s"}`);
  }

  return details;
}

/** "Alpha, Beta and 3 more". */
export function subjectSummary(
  labels: string[],
  max = 3
): { shown: string[]; remainder: number } {
  return {
    shown: labels.slice(0, max),
    remainder: Math.max(0, labels.length - max),
  };
}
