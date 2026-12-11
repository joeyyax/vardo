// ---------------------------------------------------------------------------
// Integration tests for resolveCompose — the deploy step that applies all
// Vardo transforms to a user compose file. These tests exist because unit
// tests against the individual injectors can't catch pipeline ordering
// regressions (the exact class of bug the agents outage was caused by).
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import type { ComposeFile } from "@/lib/docker/compose";
import type { DeployContext, DeployApp } from "@/lib/docker/deploy-context";

// The SSL config writer is a fs side-effect; the real implementation touches
// /etc/traefik. resolveCompose fires it as a best-effort cleanup, so stubbing
// it is fine.
vi.mock("@/lib/ssl/generate-config", () => ({
  removeAppRouteConfig: vi.fn().mockResolvedValue(undefined),
}));

// detectExposedPorts inspects a Docker image — not relevant when app has
// containerPort set, but we mock it to keep tests hermetic.
vi.mock("@/lib/docker/client", () => ({
  detectExposedPorts: vi.fn().mockResolvedValue([]),
}));

// resolveCompose queries decomposed child app rows to build per-service config
// (#745). Default to none; individual tests override via childAppsMock.
const { childAppsMock } = vi.hoisted(() => ({
  childAppsMock: vi.fn().mockResolvedValue([] as unknown[]),
}));
vi.mock("@/lib/db", () => ({
  db: { query: { apps: { findMany: childAppsMock } } },
}));

import { resolveCompose } from "@/lib/docker/deploy-steps/resolve-compose";
import { slotTraefikNames } from "@/lib/docker/traefik-slot-names";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeApp(overrides: Partial<DeployApp> = {}): DeployApp {
  return {
    id: "app-id",
    organizationId: "org-id",
    name: "agents",
    displayName: "Agents",
    description: null,
    source: "git",
    deployType: "compose",
    gitUrl: "https://github.com/example/agents",
    gitBranch: "main",
    gitKeyId: null,
    imageName: null,
    composeContent: null,
    composeFilePath: null,
    dockerfilePath: null,
    rootDirectory: null,
    autoTraefikLabels: true,
    containerPort: 3000,
    autoDeploy: true,
    exposedPorts: null,
    restartPolicy: "unless-stopped",
    projectId: "project-id",
    templateName: null,
    status: "active",
    needsRedeploy: false,
    cpuLimit: null,
    memoryLimit: null,
    priority: "standard",
    gpuEnabled: false,
    healthCheckTimeout: null,
    autoRollback: null,
    rollbackGracePeriod: null,
    backendProtocol: null,
    envContent: null,
    parentAppId: null,
    composeService: null,
    containerName: null,
    importedContainerId: null,
    importedComposeProject: null,
    configSource: null,
    domains: [
      {
        id: "dom-id-abcdef12",
        domain: "agents.example.com",
        isPrimary: true,
        port: null,
        sslEnabled: true,
        certResolver: "le",
        redirectTo: null,
        redirectCode: null,
      },
    ],
    ...overrides,
  };
}

function makeCtx(compose: ComposeFile, app: DeployApp): DeployContext {
  const logLines: string[] = [];
  // Cast via unknown is intentional — resolveCompose only reads a subset
  // of DeployContext fields and doesn't exercise the full lifecycle shape.
  return {
    deploymentId: "dep-id",
    appId: app.id,
    organizationId: app.organizationId,
    trigger: "manual",
    app,
    org: null,
    orgTrusted: false,
    projectAllowBindMounts: false,
    envName: "production",
    envType: "production",
    envBranchOverride: null,
    envMap: {},
    volumesList: [],
    appVolumes: [],
    effectiveSource: app.source,
    compose,
    bareCompose: compose,
    builtLocally: false,
    hostConfig: null,
    repoDir: null,
    appBase: "/tmp/vardo/apps",
    appDir: "/tmp/vardo/apps/agents/production",
    slotDir: "/tmp/vardo/apps/agents/production/green",
    newProjectName: "agents-production-green",
    activeSlot: "blue",
    newSlot: "green",
    isLocalEnv: false,
    containerPort: 3000,
    composeFileArgs: [],
    stableVolumePrefix: "agents-production",
    log: (line: string) => {
      logLines.push(line);
      return line;
    },
    stage: () => {},
    checkAbort: () => {},
    logs: { push: (line: string) => logLines.push(line) },
    logLines,
    startTime: Date.now(),
  } as unknown as DeployContext;
}

// ---------------------------------------------------------------------------
// The actual regression tests
// ---------------------------------------------------------------------------

describe("resolveCompose — vardo-network scoping (agents outage regression)", () => {
  it("attaches vardo-network only to the Traefik-routed service", async () => {
    // This is the agents-production compose, minimized. Before the fix,
    // every service ended up on vardo-network with their service name
    // as a DNS alias — so postgres/redis collided with glitchtip's
    // same-named services and ~60% of connections hit the wrong host.
    const compose: ComposeFile = {
      services: {
        dashboard: {
          name: "dashboard",
          image: "dashboard",
          networks: ["internal"],
        },
        worker: { name: "worker", image: "worker", networks: ["internal"] },
        postgres: {
          name: "postgres",
          image: "postgres:17",
          networks: ["internal"],
          volumes: ["postgres-data:/var/lib/postgresql/data"],
        },
        redis: {
          name: "redis",
          image: "redis:7",
          networks: ["internal"],
          volumes: ["redis-data:/data"],
        },
        bot: { name: "bot", image: "bot", networks: ["internal"] },
      },
      networks: { internal: null },
      volumes: { "postgres-data": null, "redis-data": null },
    };

    const ctx = makeCtx(compose, makeApp());
    await resolveCompose(ctx);

    // Dashboard is routed → joins vardo-network.
    expect(ctx.compose.services.dashboard.networks).toContain("vardo-network");
    // Everything else stays private to the project network — this is
    // THE assertion that catches the outage regression.
    expect(ctx.compose.services.postgres.networks).not.toContain("vardo-network");
    expect(ctx.compose.services.redis.networks).not.toContain("vardo-network");
    expect(ctx.compose.services.worker.networks).not.toContain("vardo-network");
    expect(ctx.compose.services.bot.networks).not.toContain("vardo-network");
  });

  it("skips vardo-network entirely when the app has no domains", async () => {
    // Worker-only stacks have no ingress → nothing should join vardo-network.
    // The previous fallback was "attach everywhere when no routed service",
    // which is exactly the bug.
    const compose: ComposeFile = {
      services: {
        worker: { name: "worker", image: "worker" },
        queue: { name: "queue", image: "redis:7" },
      },
    };

    const ctx = makeCtx(compose, makeApp({ domains: [] }));
    await resolveCompose(ctx);

    // Defensive: services may have `networks: undefined` when no network
    // was ever attached — ?? [] so .not.toContain works either way.
    expect(ctx.compose.services.worker.networks ?? []).not.toContain("vardo-network");
    expect(ctx.compose.services.queue.networks ?? []).not.toContain("vardo-network");
    expect(ctx.compose.networks?.["vardo-network"]).toBeUndefined();
  });

  it("still tags every service with vardo.* labels regardless of network scoping", async () => {
    // Scoping vardo-network must NOT affect the labels — the metrics/
    // discovery layer depends on every vardo-managed container being
    // tagged with vardo.project / vardo.environment / etc.
    const compose: ComposeFile = {
      services: {
        dashboard: { name: "dashboard", image: "dashboard" },
        postgres: {
          name: "postgres",
          image: "postgres:17",
          volumes: ["data:/var/lib/postgresql/data"],
        },
      },
      volumes: { data: null },
    };

    const ctx = makeCtx(compose, makeApp());
    await resolveCompose(ctx);

    expect(ctx.compose.services.dashboard.labels?.["vardo.project"]).toBe("agents");
    expect(ctx.compose.services.postgres.labels?.["vardo.project"]).toBe("agents");
    expect(ctx.compose.services.postgres.labels?.["vardo.managed"]).toBe("true");
  });

  it("skips GPU reservations for services mounting externalized volumes", async () => {
    // Follow-up fix — postgres/redis should not get NVIDIA reservations
    // when the app has gpuEnabled=true.
    const compose: ComposeFile = {
      services: {
        dashboard: { name: "dashboard", image: "dashboard" },
        postgres: {
          name: "postgres",
          image: "postgres:17",
          volumes: ["data:/var/lib/postgresql/data"],
        },
      },
      volumes: { data: null },
    };

    const ctx = makeCtx(compose, makeApp({ gpuEnabled: true }));
    await resolveCompose(ctx);

    const dashDevices = ctx.compose.services.dashboard.deploy?.resources?.reservations?.devices;
    const pgDevices = ctx.compose.services.postgres.deploy?.resources?.reservations?.devices;
    expect(dashDevices?.[0]?.capabilities).toContain("gpu");
    expect(pgDevices).toBeUndefined();
  });
});

describe("resolveCompose — one Traefik backend (agents 502 regression)", () => {
  function agentsCompose(): ComposeFile {
    return {
      services: {
        dashboard: { name: "dashboard", image: "dashboard", networks: ["internal"] },
        worker: { name: "worker", image: "worker", networks: ["internal"] },
        postgres: {
          name: "postgres",
          image: "postgres:17",
          networks: ["internal"],
          volumes: ["postgres-data:/var/lib/postgresql/data"],
        },
        redis: {
          name: "redis",
          image: "redis:7",
          networks: ["internal"],
          volumes: ["redis-data:/data"],
        },
        bot: { name: "bot", image: "bot", networks: ["internal"] },
      },
      networks: { internal: null },
      volumes: { "postgres-data": null, "redis-data": null },
    };
  }

  function traefikLabels(ctx: DeployContext, service: string): Record<string, string> {
    return Object.fromEntries(
      Object.entries(ctx.compose.services[service].labels ?? {}).filter(([k]) =>
        k.startsWith("traefik."),
      ),
    );
  }

  it("enables only the routed service — the other four carry no traefik labels", async () => {
    const ctx = makeCtx(agentsCompose(), makeApp());
    await resolveCompose(ctx);

    expect(traefikLabels(ctx, "dashboard")["traefik.enable"]).toBe("true");
    expect(traefikLabels(ctx, "worker")).toEqual({});
    expect(traefikLabels(ctx, "bot")).toEqual({});
    expect(traefikLabels(ctx, "redis")).toEqual({});
    expect(traefikLabels(ctx, "postgres")).toEqual({});
  });

  it("declares the app's load balancer exactly once", async () => {
    const ctx = makeCtx(agentsCompose(), makeApp());
    await resolveCompose(ctx);

    const declaring = Object.keys(ctx.compose.services).filter((n) =>
      Object.keys(ctx.compose.services[n].labels ?? {}).some((k) =>
        k.startsWith("traefik.http.services.agents.loadbalancer"),
      ),
    );
    expect(declaring).toEqual(["dashboard"]);
  });

  it("honors traefik.enable=false through the strip, the pick and the overlay", async () => {
    // The opt-out added by hand: bot would otherwise win on file order.
    const compose = agentsCompose();
    compose.services.bot.labels = { "traefik.enable": "false" };
    compose.services.redis.labels = { "traefik.enable": "false" };

    const ctx = makeCtx(
      { ...compose, services: { bot: compose.services.bot, ...compose.services } },
      makeApp(),
    );
    await resolveCompose(ctx);

    expect(ctx.compose.services.bot.labels?.["traefik.enable"]).toBe("false");
    expect(ctx.compose.services.redis.labels?.["traefik.enable"]).toBe("false");
    expect(ctx.compose.services.dashboard.labels?.["traefik.enable"]).toBe("true");
    // The bare compose written to disk keeps the opt-out too.
    expect(ctx.bareCompose.services.bot.labels?.["traefik.enable"]).toBe("false");
    expect(ctx.compose.services.bot.networks ?? []).not.toContain("vardo-network");
  });
});

describe("resolveCompose — per-child config (#745)", () => {
  it("builds serviceConfig from child rows and attaches GPU to a child-toggled service", async () => {
    // Parent GPU is OFF; the worker child has gpuEnabled — its device must be
    // injected even though it mounts a named volume (stateful skip bypassed).
    childAppsMock.mockResolvedValueOnce([
      { composeService: "worker", cpuLimit: 4, memoryLimit: 2048, gpuEnabled: true },
      { composeService: "web", cpuLimit: null, memoryLimit: null, gpuEnabled: false },
    ]);

    const compose: ComposeFile = {
      services: {
        web: { name: "web", image: "web", networks: ["internal"] },
        worker: {
          name: "worker",
          image: "worker",
          networks: ["internal"],
          volumes: ["model-data:/models"],
        },
      },
      networks: { internal: null },
      volumes: { "model-data": null },
    };

    const ctx = makeCtx(compose, makeApp({ gpuEnabled: false }));
    await resolveCompose(ctx);

    // Per-service config carries child overrides for the overlay step. These
    // children have no priority of their own → they inherit the parent's
    // (makeApp defaults to "standard").
    expect(ctx.serviceConfig.worker).toEqual({ cpuLimit: 4, memoryLimit: 2048, gpuEnabled: true, priority: "standard" });
    expect(ctx.serviceConfig.web).toEqual({ cpuLimit: null, memoryLimit: null, gpuEnabled: false, priority: "standard" });

    // The child GPU toggle injected a device onto worker, not web.
    const workerDevices = ctx.compose.services.worker.deploy?.resources?.reservations?.devices;
    expect(workerDevices?.[0]?.capabilities).toContain("gpu");
    expect(ctx.compose.services.web.deploy?.resources?.reservations?.devices).toBeUndefined();
  });

  it("leaves serviceConfig empty for a non-decomposed app", async () => {
    const compose: ComposeFile = {
      services: { app: { name: "app", image: "app" } },
    };
    const ctx = makeCtx(compose, makeApp());
    await resolveCompose(ctx);
    expect(ctx.serviceConfig).toEqual({});
  });

  it("inherits the parent's priority when a child's is null, honors an explicit override", async () => {
    childAppsMock.mockResolvedValueOnce([
      { composeService: "api", cpuLimit: null, memoryLimit: null, gpuEnabled: false, priority: null },
      { composeService: "cache", cpuLimit: null, memoryLimit: null, gpuEnabled: false, priority: "disposable" },
    ]);
    const compose: ComposeFile = {
      services: {
        api: { name: "api", image: "api" },
        cache: { name: "cache", image: "cache" },
      },
    };
    const ctx = makeCtx(compose, makeApp({ priority: "critical" }));
    await resolveCompose(ctx);
    // api inherits the parent's critical tier; cache's explicit choice wins.
    expect(ctx.serviceConfig.api.priority).toBe("critical");
    expect(ctx.serviceConfig.cache.priority).toBe("disposable");
  });
});

describe("resolveCompose — per-child domain targeting (decomposed children)", () => {
  const twoService: ComposeFile = {
    services: {
      web: { name: "web", image: "web" },
      worker: { name: "worker", image: "worker" },
    },
  };

  it("routes a domain tagged with a child service name to that service, not the primary", async () => {
    const app = makeApp({
      domains: [
        {
          id: "dom-child-1",
          domain: "worker.example.com",
          isPrimary: true,
          port: null,
          sslEnabled: true,
          certResolver: "le",
          redirectTo: null,
          redirectCode: null,
          serviceName: "worker",
        },
      ],
    });
    const ctx = makeCtx({ ...twoService, services: { ...twoService.services } }, app);
    await resolveCompose(ctx);

    // The domain targets the worker service → worker joins vardo-network and
    // gets the Traefik router; the auto-detected primary (web) does not.
    expect(ctx.compose.services.worker.networks).toContain("vardo-network");
    expect(
      Object.keys(ctx.compose.services.worker.labels ?? {}).some((k) => k.startsWith("traefik.")),
    ).toBe(true);
    expect(ctx.compose.services.web.networks ?? []).not.toContain("vardo-network");
  });

  it("falls back to the primary service when a domain has no serviceName", async () => {
    // makeApp's default domain has no serviceName → targets the primary (web).
    const ctx = makeCtx({ ...twoService, services: { ...twoService.services } }, makeApp());
    await resolveCompose(ctx);
    expect(ctx.compose.services.web.networks).toContain("vardo-network");
    expect(ctx.compose.services.worker.networks ?? []).not.toContain("vardo-network");
  });
});

describe("resolveCompose — domain service pin (formbricks regression)", () => {
  const formbricks = (): ComposeFile => ({
    services: {
      "formbricks-db": {
        name: "formbricks-db",
        image: "pgvector/pgvector:pg17",
        volumes: ["db-data:/var/lib/postgresql/data"],
      },
      formbricks: { name: "formbricks", image: "ghcr.io/formbricks/formbricks:v3.1.5" },
    },
    volumes: { "db-data": null },
  });
  const domain = (serviceName: string | null) => ({
    id: "dom-forms-1234",
    domain: "forms.example.com",
    isPrimary: true,
    port: 3000,
    sslEnabled: true,
    certResolver: "le",
    redirectTo: null,
    redirectCode: null,
    serviceName,
  });
  const routed = (compose: ComposeFile) =>
    Object.keys(compose.services).filter((name) =>
      Object.keys(compose.services[name].labels ?? {}).some((k) => k.startsWith("traefik.http.routers.")),
    );

  it("routes to the domain row's stored service_name", async () => {
    const ctx = makeCtx(formbricks(), makeApp({ containerPort: null, domains: [domain("formbricks")] }));
    await resolveCompose(ctx);
    expect(routed(ctx.compose)).toEqual(["formbricks"]);
    expect(ctx.logLines.join("\n")).not.toContain("nothing identifies");
  });

  it("never routes an unpinned domain to the database", async () => {
    const ctx = makeCtx(formbricks(), makeApp({ containerPort: null, domains: [domain(null)] }));
    await resolveCompose(ctx);
    expect(routed(ctx.compose)).toEqual(["formbricks"]);
  });
});

describe("resolveCompose — restart policy", () => {
  const stack: ComposeFile = {
    services: {
      web: { name: "web", image: "app:latest" },
      postgres: { name: "postgres", image: "postgres:17", restart: "no" },
    },
  };
  const fresh = () => ({ ...stack, services: { ...stack.services } });

  it("applies the app's restart policy column", async () => {
    const ctx = makeCtx(fresh(), makeApp({ restartPolicy: "on-failure" }));
    await resolveCompose(ctx);

    expect(ctx.compose.services.web.restart).toBe("on-failure");
    expect(ctx.compose.services.postgres.restart).toBe("on-failure");
  });

  it("gives a service with no declared policy the default", async () => {
    const ctx = makeCtx(fresh(), makeApp({ restartPolicy: null }));
    await resolveCompose(ctx);

    expect(ctx.compose.services.web.restart).toBe("unless-stopped");
  });

  it("leaves the bare compose carrying the author's own value", async () => {
    const ctx = makeCtx(fresh(), makeApp({ restartPolicy: "unless-stopped" }));
    await resolveCompose(ctx);

    expect(ctx.compose.services.postgres.restart).toBe("unless-stopped");
    expect(ctx.bareCompose.services.postgres.restart).toBe("no");
  });
});

describe("resolveCompose — project network", () => {
  const NET = "vardo-p-project-id-production";
  const stack = (): ComposeFile => ({
    services: {
      web: { name: "web", image: "app:latest" },
      postgres: { name: "postgres", image: "postgres:17", "x-vardo-shared": true },
    },
  });

  it("attaches every service and logs it, keeping vardo-network to the routed one", async () => {
    const ctx = makeCtx(stack(), makeApp({ containerPort: 3000 }));
    ctx.projectNetwork = NET;
    await resolveCompose(ctx);

    expect(ctx.compose.services.web.networks).toEqual(["default", NET, "vardo-network"]);
    expect(ctx.compose.services.postgres.networks).toEqual(["default", NET]);
    expect(ctx.compose.networks?.[NET]).toEqual({ external: true });
    expect((ctx as unknown as { logLines: string[] }).logLines).toContain(
      `[deploy] project network ${NET}: attached web, postgres`,
    );
  });

  it("leaves networks as before without one", async () => {
    const ctx = makeCtx(stack(), makeApp({ containerPort: 3000 }));
    await resolveCompose(ctx);

    expect(ctx.compose.services.web.networks).toEqual(["default", "vardo-network"]);
    expect(ctx.compose.services.postgres.networks).toBeUndefined();
  });
});

describe("resolveCompose — domains on different services", () => {
  const stack = (): ComposeFile => ({
    services: {
      api: { name: "api", image: "api:latest" },
      web: { name: "web", image: "web:latest" },
    },
  });
  const domain = (id: string, serviceName: string, port: number, pathPrefix: string | null = null) => ({
    id,
    domain: "example.test",
    isPrimary: pathPrefix === null,
    port,
    sslEnabled: true,
    certResolver: "le",
    redirectTo: null,
    redirectCode: null,
    serviceName,
    pathPrefix,
  });

  /** The services one container's routers use and the service ports it declares. */
  function routing(labels: Record<string, string> | undefined) {
    const entries = Object.entries(labels ?? {});
    const routers = [
      ...new Set(entries.filter(([k]) => /^traefik\.http\.routers\.[^.]+\.service$/.test(k)).map(([, v]) => v)),
    ];
    const ports: Record<string, string> = {};
    for (const [k, v] of entries) {
      const m = /^traefik\.http\.services\.([^.]+)\.loadbalancer\.server\.port$/.exec(k);
      if (m) ports[m[1]] = v;
    }
    return { routers, ports };
  }

  it("gives each service its own Traefik service, slot suffix included", async () => {
    const app = makeApp({
      containerPort: null,
      domains: [domain("dom-aaaaaaaa", "api", 8150), domain("dom-bbbbbbbb", "web", 8160, "/app")],
    });
    const ctx = makeCtx(stack(), app);
    await resolveCompose(ctx);
    const slotted = slotTraefikNames(ctx.compose, "blue");

    const api = routing(slotted.services.api.labels);
    const web = routing(slotted.services.web.labels);
    expect(api.routers).toEqual(["agents-api-blue"]);
    expect(web.routers).toEqual(["agents-web-blue"]);
    expect(api.ports).toEqual({ "agents-api": "8150", "agents-api-blue": "8150" });
    expect(web.ports).toEqual({ "agents-web": "8160", "agents-web-blue": "8160" });
  });

  it("keeps the app's name when every domain serves one service", async () => {
    const app = makeApp({
      containerPort: null,
      domains: [domain("dom-aaaaaaaa", "api", 8150), domain("dom-bbbbbbbb", "api", 8150, "/app")],
    });
    const ctx = makeCtx(stack(), app);
    await resolveCompose(ctx);

    const api = routing(slotTraefikNames(ctx.compose, "blue").services.api.labels);
    expect(api.routers).toEqual(["agents-blue"]);
    expect(api.ports).toEqual({ agents: "8150", "agents-blue": "8150" });
  });
});
