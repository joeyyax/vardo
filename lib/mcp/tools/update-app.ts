import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cpuLimitSchema, repoFilePathSchema, imageRefSchema } from "@/lib/api/create-app-schema";
import { db } from "@/lib/db";
import { apps, projects } from "@/lib/db/schema";
import { eq, and } from "drizzle-orm";
import { slidingWindowRateLimit } from "@/lib/api/rate-limit";
import { systemManagedRefusal } from "@/lib/api/system-managed";
import { sharedMarkerTypeErrors } from "@/lib/docker/compose";
import type { McpAuthContext } from "../auth";
import { accessDenied, canAccessOrg } from "../scope";
import { readableApp } from "@/lib/api/readable-app";
import { MaskedComposeError, unmaskComposeEnv } from "@/lib/docker/compose-mask";
import { GIT_URL_MASKED_MESSAGE, gitBranchUpdateSchema, gitUrlUpdateSchema } from "@/lib/api/git-fields";
import { gitUrlUpdateColumns } from "@/lib/api/git-credentials";
import { deployPathsSchema } from "@/lib/git-integration/deploy-paths";
import { DEPLOY_STRATEGIES } from "@/lib/docker/deploy-strategy";

// 10 updates per 5 minutes per user/org pair.
const UPDATE_RATE_LIMIT = 10;
const UPDATE_RATE_WINDOW_MS = 5 * 60 * 1000;

const updateSchema = z.object({
  displayName: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  projectId: z.string().min(1).optional(),
  containerPort: z.number().int().positive().nullable().optional(),
  autoTraefikLabels: z.boolean().optional(),
  autoDeploy: z.boolean().optional(),
  deployPaths: deployPathsSchema
    .describe("Repo paths a push has to change to auto-deploy the app, from the repo root: apps/web/**, packages or pnpm-lock.yaml. Empty deploys every push. Manual, API and MCP deploys and rollbacks ignore it.")
    .optional(),
  gitBranch: gitBranchUpdateSchema.nullable().optional(),
  rootDirectory: z.string().nullable().optional(),
  source: z.enum(["git", "direct"]).optional(),
  deployType: z.enum(["compose", "dockerfile", "image", "static", "nixpacks", "railpack"]).optional(),
  composeContent: z.string().max(512000).nullable().optional(),
  composeFilePath: repoFilePathSchema.nullable().optional(),
  dockerfilePath: repoFilePathSchema.nullable().optional(),
  gitUrl: gitUrlUpdateSchema.nullable().optional(),
  imageName: imageRefSchema.nullable().optional(),
  restartPolicy: z.string().nullable().optional(),
  cpuLimit: cpuLimitSchema.nullable().optional(),
  memoryLimit: z.number().int().min(64).max(65536).nullable().optional(),
  priority: z.enum(["critical", "standard", "disposable"]).nullable().optional(), // null = inherit parent (decomposed child)
  backendProtocol: z.enum(["http", "https"]).nullable().optional(),
  healthCheckTimeout: z.number().int().min(10).max(600).nullable().optional(),
  deployStrategy: z
    .enum(DEPLOY_STRATEGIES)
    .describe("blue-green runs the new version next to the old one until it is healthy; stop-first stops the old one first, for apps whose data only one process can open")
    .optional(),
  autoRollback: z.boolean().optional(),
  rollbackGracePeriod: z.number().int().min(10).max(600).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
}).strict();

export function registerUpdateApp(
  server: McpServer,
  context: McpAuthContext
) {
  server.tool(
    "vardo_update_app",
    "Update configuration for a specific app. Pass any subset of fields to update: displayName, description, projectId, containerPort, gitBranch, autoDeploy, deployPaths, deployType, deployStrategy, resource limits, etc. Does not trigger a deploy — use vardo_deploy_app after updating if needed.",
    {
      appId: z.string().describe("The app ID to update"),
      config: updateSchema.describe("Partial config object with fields to update"),
    },
    async ({ appId, config }) => {
      const rl = await slidingWindowRateLimit(
        `${context.userId}:${context.organizationId}`,
        "mcp:update-app",
        UPDATE_RATE_LIMIT,
        UPDATE_RATE_WINDOW_MS
      );
      if (rl.limited) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: `Rate limit exceeded. Try again in ${rl.retryAfterSeconds}s.`,
              }),
            },
          ],
          isError: true,
        };
      }

      const existingApp = await db.query.apps.findFirst({
        where: eq(apps.id, appId),
        columns: {
          id: true,
          name: true,
          organizationId: true,
          isSystemManaged: true,
          composeContent: true,
          gitUrl: true,
          gitCredentials: true,
        },
      });

      if (!existingApp || !(await canAccessOrg(context, existingApp.organizationId, "app.config"))) {
        return accessDenied("App");
      }

      // A foreign project would grant its bind-mount and docker-socket privileges on next deploy.
      if (config.projectId) {
        const project = await db.query.projects.findFirst({
          where: and(
            eq(projects.id, config.projectId),
            eq(projects.organizationId, existingApp.organizationId)
          ),
          columns: { id: true },
        });
        if (!project) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ error: "Project not found in this app's organization" }),
              },
            ],
            isError: true,
          };
        }
      }

      const refused = systemManagedRefusal(existingApp, "edit");
      if (refused) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: refused }) }],
          isError: true,
        };
      }

      // Must be a boolean; a quoted marker is dropped at deploy and the service gets blue/green'd.
      const markerErrors = config.composeContent
        ? sharedMarkerTypeErrors(config.composeContent)
        : [];
      if (markerErrors.length > 0) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: markerErrors.join("\n") }) }],
          isError: true,
        };
      }

      let gitColumns: ReturnType<typeof gitUrlUpdateColumns> | undefined;
      if (config.gitUrl !== undefined) {
        gitColumns = gitUrlUpdateColumns(config.gitUrl, existingApp, existingApp.organizationId);
        if (!gitColumns) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: GIT_URL_MASKED_MESSAGE }) }],
            isError: true,
          };
        }
      }

      // A masked read sent back keeps the saved values.
      if (config.composeContent) {
        try {
          config.composeContent = unmaskComposeEnv(config.composeContent, existingApp.composeContent);
        } catch (err) {
          if (!(err instanceof MaskedComposeError)) throw err;
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }) }],
            isError: true,
          };
        }
      }

      const [updated] = await db
        .update(apps)
        .set({ ...config, ...gitColumns, updatedAt: new Date() })
        .where(
          and(eq(apps.id, appId), eq(apps.organizationId, existingApp.organizationId))
        )
        .returning();

      if (!updated) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ error: "Update failed" }),
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                app: readableApp(updated, await canAccessOrg(context, existingApp.organizationId, "env.reveal")),
                updatedFields: Object.keys(config),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );
}
