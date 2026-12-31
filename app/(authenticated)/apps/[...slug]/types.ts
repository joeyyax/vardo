import type { SecurityHeaderConfig } from "@/lib/security/response-headers";
import type { UiDensity } from "@/lib/db/schema/enums";
import type { ServiceKind } from "@/lib/db/schema/enums";
import type { AppCondition } from "@/lib/docker/conditions";
import type { ExitReason } from "@/lib/docker/exit-reason";
import type { FeatureFlags } from "@/lib/config/features";
import type { Incident, RestartReading } from "@/lib/ui/stability";
import type { LifecycleEvent } from "@/lib/ui/lifecycle";
import type { BuildPlanRecord } from "@/lib/docker/build-plan";
import type { BuildOutcome, ImageTransfer } from "@/lib/docker/build-placement";

export type Deployment = {
  id: string;
  status: "queued" | "running" | "success" | "failed" | "cancelled" | "rolled_back" | "superseded";
  supersededBy: string | null;
  trigger: "manual" | "webhook" | "api" | "rollback" | "relay" | "poll";
  gitSha: string | null;
  gitMessage: string | null;
  durationMs: number | null;
  log: string | null;
  environmentId: string | null;
  configSnapshot: Record<string, unknown> | null;
  rollbackFromId: string | null;
  /** Post-deploy work a successful deploy did not finish. */
  postDeployError: string | null;
  buildPlan: BuildPlanRecord | null;
  /** The build target the build ran on or fell back from; null when it built here. */
  buildTargetName?: string | null;
  buildOutcome?: BuildOutcome | null;
  buildFallbackReason?: string | null;
  imageTransfer?: ImageTransfer | null;
  imageTransferMs?: number | null;
  imageTransferBytes?: number | null;
  slot: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  /** What an in-flight deploy waits on, null while it works. */
  waitReason?: string | null;
  waitingSince?: Date | string | null;
  /** Place in line while queued for a slot, and how many wait in that queue. */
  waitAhead?: number | null;
  waitTotal?: number | null;
  /** When it should start, while it has an estimate. */
  waitEta?: Date | string | null;
  /** Phase in flight; null on a claimed deploy that hasn't started one. */
  stage?: string | null;
  /** `held` while the requester prepares it. */
  request?: { held?: boolean } | null;
  triggeredByUser: {
    id: string;
    name: string | null;
    image: string | null;
  } | null;
};

export type Domain = {
  id: string;
  domain: string;
  serviceName: string | null;
  port: number | null;
  certResolver: string | null;
  isPrimary: boolean | null;
  /** Off drops the route on the next deploy; the row stays. */
  enabled?: boolean;
  redirectTo: string | null;
  redirectCode: number | null;
  sslEnabled?: boolean | null;
  pathPrefix?: string | null;
  stripPathPrefix?: boolean | null;
  middlewares?: string | null;
  /** `compose` rows come from the app's own Traefik labels and are read-only. */
  source?: "vardo" | "compose";
  composeRouter?: string | null;
  /** Latest certificate probe; null until the monitor has looked. */
  certCheck?: { status: string; expiresAt: Date | null; checkedAt: Date } | null;
};

export type EnvVar = {
  id: string;
  key: string;
  value?: string;
  isSecret: boolean | null;
  createdAt: Date;
  updatedAt: Date;
};

export type Environment = {
  id: string;
  name: string;
  type: "production" | "staging" | "preview" | "local";
  domain: string | null;
  gitBranch: string | null;
  isDefault: boolean | null;
  createdAt: Date;
};

export type Tag = {
  id: string;
  name: string;
  color: string;
};

export type SlotStatus = {
  activeSlot: string;
  standbySlot: string | null;
  standbyAvailable: boolean;
  standbyServiceCount?: number;
  standbyDeploymentId: string | null;
  standbyDeployment: {
    id: string;
    gitSha: string | null;
    gitMessage: string | null;
    startedAt: string;
    finishedAt: string | null;
  } | null;
};

export type RollbackPreview = {
  deploymentId: string;
  gitSha: string | null;
  gitMessage: string | null;
  deployedAt: string;
  hasEnvSnapshot: boolean;
  hasConfigSnapshot: boolean;
  configChanges: { field: string; from: string | null; to: string | null }[];
  envKeyChanges: { added: string[]; removed: string[]; changed: string[] } | null;
};

export type ChildApp = {
  id: string;
  name: string;
  displayName: string;
  composeService: string | null;
  status: string;
  parked: boolean;
  imageName: string | null;
  containerStartedAt: Date | null;
  containerPort: number | null;
  exposedPorts: { internal: number; external?: number; description?: string }[] | null;
  needsRedeploy: boolean | null;
  restartCount?: number | null;
  domains: { domain: string; isPrimary: boolean | null }[];
  /** Marked x-vardo-shared in compose, read from the stored YAML. */
  isShared?: boolean;
};

export type App = {
  id: string;
  conditions: AppCondition[] | null;
  exitReason: ExitReason | null;
  name: string;
  displayName: string;
  description: string | null;
  source: "git" | "direct";
  deployType: "compose" | "dockerfile" | "image" | "static" | "nixpacks" | "railpack";
  gitUrl: string | null;
  gitBranch: string | null;
  imageName: string | null;
  composeFilePath: string | null;
  composeContent: string | null;
  composeService: string | null;
  parentAppId: string | null;
  dockerfilePath: string | null;
  rootDirectory: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  buildProvider: "railpack" | "nixpacks" | null;
  buildCache: "use" | "skip-reuse" | "never";
  deployStrategy: "blue-green" | "stop-first";
  containerPort: number | null;
  autoTraefikLabels: boolean | null;
  autoDeploy: boolean | null;
  deployPaths: string[];
  restartPolicy: string | null;
  connectionInfo: { label: string; value: string; copyRef?: string }[] | null;
  exposedPorts: { internal: number; external?: number; description?: string }[] | null;
  cpuLimit: number | null;
  memoryLimit: number | null;
  memoryProfile?: "fixed" | "burstable" | "auto" | null;
  memoryReservation?: number | null;
  memoryAutoMinMb?: number | null;
  memoryAutoMaxMb?: number | null;
  priority: "critical" | "standard" | "disposable" | null;
  kind?: ServiceKind | null;
  kindOverride?: ServiceKind | null;
  gpuEnabled: boolean | null;
  backendProtocol: "http" | "https" | null;
  securityHeaders?: SecurityHeaderConfig;
  /** The last deploy references the headers file, so saved settings apply live. */
  securityHeadersLive?: boolean;
  diskWriteAlertThreshold: number | null;
  anomalyAlerts?: boolean;
  metadataEndpoint?: boolean;
  keepRunningOnBattery?: boolean;
  githubFeedback?: boolean | null;
  githubFeedbackError?: string | null;
  healthCheckTimeout: number | null;
  autoRollback: boolean | null;
  rollbackGracePeriod: number | null;
  projectId: string | null;
  cloneStrategy: string | null;
  dependsOn: string[] | null;
  status: "active" | "stopped" | "error" | "deploying" | "missing";
  /** When the live container started. Null on a compose parent, which has none. */
  containerStartedAt: Date | null;
  /** Null until the app's first transition. */
  statusChangedAt: Date | null;
  /** Declared off on purpose. */
  parked: boolean;
  needsRedeploy: boolean | null;
  importedContainerId: string | null;
  isSystemManaged: boolean;
  configSource: string | null;
  createdAt: Date;
  updatedAt: Date;
  deployments: Deployment[];
  domains: Domain[];
  envVars: EnvVar[];
  environments: Environment[];
  appTags?: { tag: Tag }[];
  project?: { id: string; name: string; displayName: string; color: string | null } | null;
  childApps?: ChildApp[];
};

export type AppDetailProps = {
  app: App;
  orgId: string;
  userRole: string;
  /** Instance admin, who can move a deploy to the front of its line. */
  instanceAdmin?: boolean;
  allTags?: Tag[];
  allParentApps?: { id: string; name: string; color: string }[];
  allAppNames?: string[];
  orgVarKeys?: string[];
  siblings?: { id: string; name: string; displayName: string; status: string; dependsOn: string[] | null }[];
  /** Durable stability history, newest first. */
  stabilityIncidents?: Incident[];
  /** The stored restart counter, null when there was nothing to read. */
  restarts?: RestartReading | null;
  /** Restarts, stops and starts an operator ran, newest first. */
  lifecycleEvents?: LifecycleEvent[];
  initialTab?: string;
  initialEnv?: string;
  initialSubView?: string;
  featureFlags: FeatureFlags;
  parentApp?: { id: string; name: string; displayName: string } | null;
  density?: UiDensity;
  starred?: boolean;
};
