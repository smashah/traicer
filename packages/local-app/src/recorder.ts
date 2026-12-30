import type { AppHost } from "./host";
import type { BuyerRequest, RecorderStatus } from "./contract";
import { proxyCommand, type RecordedTool, recordingCommand } from "./recording-command";

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
const count = (value: unknown): number => typeof value === "number" && value >= 0 ? value : 0;

const COMMAND_SECONDS = 24 * 60 * 60;
const READY_FOR_CHOICE = new Set(["negotiating", "quoted", "under_review"]);

/** Talks to the service that records live sessions. It runs separately, so reading old chats never slows it down. */
export const createRecorder = (host: AppHost, fetcher: typeof globalThis.fetch = globalThis.fetch) => {
  const call = async (path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<Readonly<Record<string, unknown>>> => {
    const connection = await host.recorder.connection();
    if (!connection) throw new Error("The recorder isn't running");
    const response = await fetcher(`${connection.controlBaseUrl}${path}`, {
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { authorization: `Bearer ${connection.controlToken}`, "content-type": "application/json" },
      method,
      signal: AbortSignal.timeout(method === "GET" ? 5_000 : 120_000),
    });
    const answer = record(await response.json().catch(() => ({})));
    if (!response.ok) throw new Error(typeof answer.message === "string" ? answer.message : "The recorder refused");
    return answer;
  };

  return {
    agree: (requestId: string) => call("/v1/agreements/propose", "POST", { requestId }),
    chooseTraces: (requestId: string) => call("/v1/datasets/commit", "POST", { requestId }),
    /** A command to copy for one tool. It stops working after a day. */
    command: async (tool: RecordedTool | "other", projectScopeId: string): Promise<string> => {
      const { gatewayBaseUrl, proxyUrl } = await host.recorder.connection() ?? {};
      if (tool === "other") {
        if (!proxyUrl) throw new Error("The recorder isn't running");
        return proxyCommand(proxyUrl);
      }
      if (!gatewayBaseUrl) throw new Error("The recorder isn't running");
      const { data } = await call("/v1/capture-routes", "POST", {
        captureRunId: crypto.randomUUID(),
        client: tool,
        projectScopeId,
        providers: tool === "claude-code" ? ["anthropic"] : tool === "codex" ? ["openai"] : ["anthropic", "openai"],
        ttlSeconds: COMMAND_SECONDS,
      });
      const token = record(data).routeToken;
      if (typeof token !== "string") throw new Error("The recorder didn't answer");
      return recordingCommand(tool, { gatewayBaseUrl, token });
    },
    deliver: (requestId: string) => call("/v1/deliveries/prepare", "POST", { requestId }),
    pause: () => call("/v1/control/pause", "POST", { reason: "user", scope: "all" }),
    refreshSummaries: () => call("/v1/summaries/refresh", "POST", {}),
    requests: async (): Promise<readonly BuyerRequest[]> => {
      const { items } = await call("/v1/work");
      return (Array.isArray(items) ? items : []).flatMap((value): BuyerRequest[] => {
        const item = record(value);
        const request = record(item.request);
        if (typeof request.id !== "string") return [];
        const state = String(request.status);
        const step = item.agreement
          ? (state === "seller_marked_paid" || state === "delivery_preparing" || state === "agreement_accepted" ? "deliver" : "waiting")
          : item.dataset
            ? (item.quote ? "agree" : "waiting")
            : READY_FOR_CHOICE.has(state) ? "choose" : "waiting";
        return [{ id: request.id, step, traces: count(request.requestedTraceCount) }];
      });
    },
    resume: () => call("/v1/control/resume", "POST", {}),
    start: host.recorder.start,
    status: async (): Promise<RecorderStatus> => {
      const health = await call("/v1/health").catch(() => undefined);
      if (!health) return { isProblem: false, state: "off", traice: "disconnected" };
      const calls = record(health.calls);
      const { marketplace } = health;
      return {
        ...(health.calls ? { calls: { failed: count(calls.failed), recorded: count(calls.recorded) } } : {}),
        isProblem: health.captureStatus === "degraded" || health.captureStatus === "error" || health.storage !== "ready",
        state: health.captureStatus === "paused" ? "paused" : "on",
        traice: marketplace === "connected" || marketplace === "unavailable" ? marketplace : "disconnected",
      };
    },
    stop: host.recorder.stop,
  };
};

export type Recorder = ReturnType<typeof createRecorder>;
