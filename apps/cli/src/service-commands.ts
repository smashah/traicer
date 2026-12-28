import type { DaemonConnection } from "./daemon-locator";

type ServiceFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface CallSummary {
  readonly failed: number;
  readonly lastProblem?: {
    readonly at: string;
    readonly kind: "failed" | "provider_rejected";
    readonly status?: number;
  };
  readonly providerRejected: number;
  readonly recorded: number;
}

export interface ServiceStatus {
  readonly calls?: CallSummary;
  readonly captureStatus: string;
  readonly committedManifests: number;
  readonly controlUrl: string;
  readonly database: string;
  readonly gateway: string;
  readonly gatewayUrl: string;
  readonly marketplace: "connected" | "disconnected" | "unavailable";
  readonly pendingManifests: number;
  readonly pid?: number;
  readonly protocolVersion?: 1 | 2;
  readonly proxyUrl?: string;
  readonly running: true;
  readonly storage: "ready" | "unavailable";
}

export interface ProviderUrls {
  readonly anthropic: string;
  readonly expiresAt: string;
  readonly openai: string;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const parseCallSummary = (value: unknown): CallSummary | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const { failed, lastProblem, providerRejected, recorded } = value as Record<string, unknown>;
  if (!isCount(failed) || !isCount(providerRejected) || !isCount(recorded)) return undefined;
  const problem = lastProblem as Record<string, unknown> | undefined;
  return {
    failed,
    ...(problem && typeof problem.at === "string"
      ? {
          lastProblem: {
            at: problem.at,
            kind: problem.kind === "provider_rejected" ? "provider_rejected" as const : "failed" as const,
            ...(isCount(problem.status) ? { status: problem.status } : {}),
          },
        }
      : {}),
    providerRejected,
    recorded,
  };
};

const describeProblem = (problem: NonNullable<CallSummary["lastProblem"]>): string => {
  if (problem.kind === "failed") {
    return "the provider replied, but Traicer couldn't save the call. Check your storage with `traicer status`";
  }
  const hint = problem.status === 401 || problem.status === 403
    ? ". Check that your coding agent is signed in"
    : "";
  return `the provider refused the call (HTTP ${problem.status ?? "error"}), and only successful calls are recorded${hint}`;
};

export const formatRunReceipt = (calls: CallSummary): string => {
  const noun = calls.recorded === 1 ? "call" : "calls";
  const missed = calls.failed + calls.providerRejected;
  if (calls.recorded === 0 && missed === 0) {
    return "Traicer recorded nothing: no supported model calls reached it.";
  }
  if (calls.recorded === 0 && calls.lastProblem) {
    return `Traicer recorded nothing: ${describeProblem(calls.lastProblem)}.`;
  }
  return `Traicer recorded ${calls.recorded} ${noun} from this session${missed > 0 ? `; ${missed} not recorded` : ""}.`;
};

export const createServiceClient = (options: {
  readonly connection: DaemonConnection;
  readonly controlToken: string;
  readonly fetcher?: ServiceFetch;
}) => {
  const fetcher = options.fetcher ?? globalThis.fetch;
  const authorization = { authorization: `Bearer ${options.controlToken}` };
  return {
    status: async (): Promise<ServiceStatus> => {
      const response = await fetcher(`${options.connection.controlBaseUrl}/v1/health`, {
        headers: authorization,
      });
      if (!response.ok) throw new Error("Traicer health is unavailable");
      const body = await response.json() as {
        readonly calls?: unknown;
        readonly captureStatus?: unknown;
        readonly database?: unknown;
        readonly gateway?: unknown;
        readonly manifests?: { readonly committed?: unknown; readonly pending?: unknown };
        readonly marketplace?: unknown;
        readonly storage?: unknown;
      };
      const calls = parseCallSummary(body.calls);
      return {
        ...(calls ? { calls } : {}),
        captureStatus: typeof body.captureStatus === "string" ? body.captureStatus : "unknown",
        committedManifests: typeof body.manifests?.committed === "number" ? body.manifests.committed : 0,
        controlUrl: options.connection.controlBaseUrl,
        database: typeof body.database === "string" ? body.database : "unknown",
        gateway: typeof body.gateway === "string" ? body.gateway : "unknown",
        gatewayUrl: options.connection.gatewayBaseUrl,
        marketplace: body.marketplace === "connected"
          ? "connected"
          : body.marketplace === "unavailable"
          ? "unavailable"
          : "disconnected",
        pendingManifests: typeof body.manifests?.pending === "number" ? body.manifests.pending : 0,
        ...(options.connection.pid === undefined ? {} : { pid: options.connection.pid }),
        ...(options.connection.protocolVersion === undefined
          ? {}
          : { protocolVersion: options.connection.protocolVersion }),
        ...(options.connection.proxyBaseUrl === undefined
          ? {}
          : { proxyUrl: options.connection.proxyBaseUrl }),
        running: true,
        storage: body.storage === "ready" ? "ready" : "unavailable",
      };
    },
    urls: async (projectScopeId: string): Promise<ProviderUrls> => {
      const response = await fetcher(`${options.connection.controlBaseUrl}/v1/capture-routes`, {
        body: JSON.stringify({
          captureRunId: crypto.randomUUID(),
          client: "opencode",
          projectScopeId,
          providers: ["anthropic", "openai"],
          routeId: crypto.randomUUID(),
          ttlSeconds: 43_200,
        }),
        headers: { ...authorization, "content-type": "application/json" },
        method: "POST",
      });
      if (!response.ok) throw new Error("Traicer could not issue provider gateway URLs");
      const body = await response.json() as {
        readonly data?: { readonly expiresAt?: unknown; readonly routeToken?: unknown };
      };
      if (typeof body.data?.expiresAt !== "string" || typeof body.data.routeToken !== "string") {
        throw new Error("Traicer returned invalid provider gateway URLs");
      }
      return {
        anthropic: `${options.connection.gatewayBaseUrl}/anthropic/${body.data.routeToken}`,
        expiresAt: body.data.expiresAt,
        openai: `${options.connection.gatewayBaseUrl}/openai/${body.data.routeToken}/v1`,
      };
    },
  };
};

export const formatServiceStatus = (status: ServiceStatus): string => [
  `Daemon: running${status.pid ? ` (pid ${status.pid})` : ""}`,
  `Capture: ${status.captureStatus}`,
  ...(status.calls ? [
    `Calls since start: ${status.calls.recorded} recorded, ${status.calls.failed + status.calls.providerRejected} not recorded`,
    ...(status.calls.lastProblem
      ? [`Last problem: ${describeProblem(status.calls.lastProblem)} (${status.calls.lastProblem.at})`]
      : []),
  ] : []),
  `Storage database: ${status.database}`,
  `Seller storage: ${status.storage}`,
  `Gateway: ${status.gateway} at ${status.gatewayUrl}`,
  ...(status.proxyUrl ? [`Explicit TLS proxy: ${status.proxyUrl}`] : []),
  `Marketplace: ${status.marketplace === "connected" ? "account connected" : status.marketplace === "unavailable" ? "account configured, reconciliation unavailable" : "account not connected"}`,
  `Manifests: ${status.committedManifests} reconciled, ${status.pendingManifests} pending`,
].join("\n");

export const formatProviderUrls = (urls: ProviderUrls): string => [
  "These short-lived URLs are bearer capabilities. Do not paste them into issues or logs.",
  `Anthropic base URL: ${urls.anthropic}`,
  `OpenAI base URL:    ${urls.openai}`,
  `Expires:            ${urls.expiresAt}`,
].join("\n");

export const formatInstructions = (urls?: ProviderUrls): string => [
  "Run supported coding agents through a scoped route:",
  "  traicer run -- claude",
  "  traicer run -- codex",
  "  traicer run -- opencode",
  "",
  "Link the current repository once before the first run:",
  "  traicer project link",
  "",
  ...(urls
    ? [
        "Direct SDK configuration (short-lived bearer capabilities):",
        `  ANTHROPIC_BASE_URL=${JSON.stringify(urls.anthropic)}`,
        `  OPENAI_BASE_URL=${JSON.stringify(urls.openai)}`,
        `  Expires ${urls.expiresAt}`,
      ]
    : ["Use `traicer urls --reveal` only when a direct SDK needs the raw base URLs."]),
].join("\n");
