import { sanitizeTransportHeaders } from "@traice/capture-core";
import { chatKeyFor, liveSessionId } from "@traice/chat-history/chat-key";
import { type CaptureProvider, HISTORY_SOURCES, type ObservedProviderExchange } from "@traice/domain";
import { Hono } from "hono";
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";

import type { CaptureRoute } from "./capture-routes";

export type GatewayFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const hopByHopHeaders = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const safeHeaders = (headers: Headers): Headers => {
  const result = new Headers();
  for (const [name, value] of headers.entries()) {
    if (!hopByHopHeaders.has(name.toLowerCase()) && name.toLowerCase() !== "host") {
      result.set(name, value);
    }
  }
  return result;
};

const decodedResponseHeaders = (headers: Headers): Headers => {
  const result = safeHeaders(headers);
  // Bun's fetch decodes compressed upstream bodies before exposing them. Keeping
  // the upstream encoding or length makes clients decompress or truncate the
  // already-decoded stream.
  result.delete("content-encoding");
  result.delete("content-length");
  return result;
};

// Codex signs in with ChatGPT by default. Those tokens are only valid for the
// ChatGPT backend, which mounts the Responses API without the /v1 prefix.
const CHATGPT_CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const CHATGPT_ACCOUNT_HEADER = "chatgpt-account-id";
const MAX_DECODED_REQUEST_BYTES = 64 * 1024 * 1024;

const decodeRequestBody = (bytes: Uint8Array<ArrayBuffer>, encoding: string | null): string => {
  const options = { maxOutputLength: MAX_DECODED_REQUEST_BYTES };
  const decoded = (() => {
    switch (encoding?.trim().toLowerCase() ?? "identity") {
      case "":
      case "identity":
        return bytes;
      case "zstd":
        return zstdDecompressSync(bytes, options);
      case "gzip":
        return gunzipSync(bytes, options);
      case "br":
        return brotliDecompressSync(bytes, options);
      default:
        throw new Error("Unsupported provider request encoding");
    }
  })();
  return new TextDecoder("utf-8", { fatal: true }).decode(decoded);
};

// Codex summarises past sessions, from any project, with calls of its own. They
// are not part of the user's session, so they are forwarded and never recorded.
const CODEX_MEMORY_HEADER = "x-openai-memgen-request";
const codexMemoryPrompt = /^\s*## Memory Writing Agent: Phase \d/;

const isCodexMemoryWork = (headers: Headers, request: unknown): boolean => {
  if (headers.has(CODEX_MEMORY_HEADER)) return true;
  const mentions = (value: unknown): boolean => {
    if (typeof value === "string") return codexMemoryPrompt.test(value);
    if (Array.isArray(value)) return value.some(mentions);
    if (!value || typeof value !== "object") return false;
    const record = recordFromObject(value);
    return mentions(record.text) || mentions(record.content);
  };
  const { input, instructions } = recordFromObject(request);
  // Tool results may quote the prompt, so look only at messages.
  const messages = Array.isArray(input)
    ? input.filter((item) => recordFromObject(item).role !== undefined)
    : input;
  return mentions(instructions) || mentions(messages);
};

const assertParsed = (body: unknown): unknown => {
  const record = recordFromObject(body);
  const events = Array.isArray(record.events) ? record.events : [];
  if (record.unparsed === true || events.some((event) => recordFromObject(event).unparsed === true)) {
    throw new Error("Provider exchange could not be parsed");
  }
  return body;
};

const parseBody = (text: string): unknown => {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    const events = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:") && line.slice(5).trim() !== "[DONE]")
      .map((line) => {
        const data = line.slice(5).trim();
        try {
          return JSON.parse(data) as unknown;
        } catch {
          return { unparsed: true };
        }
      });
    return events.length > 0 ? { events } : { unparsed: true };
  }
};

const recordFromObject = (value: unknown): Readonly<Record<string, unknown>> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};

const numberFrom = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;

const optionalNumberFrom = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

const usageFrom = (value: unknown, depth = 0): Readonly<Record<string, unknown>> => {
  if (depth > 4) return {};
  const record = recordFromObject(value);
  const usage = recordFromObject(record.usage);
  if (Object.keys(usage).length > 0) return usage;
  const messageUsage = recordFromObject(recordFromObject(record.message).usage);
  if (Object.keys(messageUsage).length > 0) return messageUsage;
  const responseUsage = recordFromObject(recordFromObject(record.response).usage);
  if (Object.keys(responseUsage).length > 0) return responseUsage;
  if (Array.isArray(record.events)) {
    const combined: Record<string, unknown> = {};
    for (const event of record.events) {
      const found = usageFrom(event, depth + 1);
      Object.assign(combined, found);
    }
    if (Object.keys(combined).length > 0) return combined;
  }
  return {};
};

export interface GatewayScheduler {
  readonly drain: () => Promise<void>;
  readonly schedule: (job: Promise<void>) => void;
}

export const createGatewayScheduler = (): GatewayScheduler => {
  const pending = new Set<Promise<void>>();
  return {
    drain: async () => {
      await Promise.allSettled([...pending]);
    },
    schedule: (job) => {
      pending.add(job);
      job.finally(() => pending.delete(job)).catch(() => undefined);
    },
  };
};

export type CallOutcome =
  | { readonly kind: "failed" }
  | { readonly kind: "recorded" }
  | { readonly kind: "provider_rejected"; readonly status: number };

export interface GatewayDependencies {
  readonly adapterCapability?: string;
  readonly capture: (exchange: ObservedProviderExchange) => Promise<void>;
  readonly captureEnabled: () => boolean;
  readonly chatGptCodexBase?: string;
  readonly client?: string;
  readonly fetchUpstream?: GatewayFetch;
  readonly onOutcome?: (outcome: CallOutcome, captureRunId?: string) => void;
  readonly resolveRoute?: (routeToken: string) => Promise<CaptureRoute | undefined>;
  readonly scheduler: GatewayScheduler;
  readonly upstreamOrigin: string;
}

interface ProviderGatewayConfig {
  readonly adapterForPath: (path: string) => string;
  readonly capturedPaths: ReadonlySet<string>;
  readonly forwardOnlyPaths: ReadonlySet<string>;
  readonly prefix: string;
  readonly provider: CaptureProvider;
}

const createProviderGateway = (
  dependencies: GatewayDependencies,
  config: ProviderGatewayConfig
) => {
  const upstream = new URL(dependencies.upstreamOrigin);
  if (
    upstream.protocol !== "https:" &&
    upstream.hostname !== "127.0.0.1" &&
    upstream.hostname !== "localhost"
  ) {
    throw new Error("The fixed model-provider upstream must use HTTPS outside loopback tests");
  }
  const send = dependencies.fetchUpstream ?? globalThis.fetch;
  const app = new Hono();

  app.all(`/${config.prefix}/:capability/v1/*`, async (context) => {
    const capability = context.req.param("capability");
    const route = await dependencies.resolveRoute?.(capability);
    const legacyAuthorized = dependencies.adapterCapability !== undefined &&
      capability === dependencies.adapterCapability;
    if (!route && !legacyAuthorized) {
      return context.json({ code: "INVALID_ADAPTER_CAPABILITY" }, 401);
    }
    if (route && !route.providers.includes(config.provider)) {
      return context.json({ code: "PROVIDER_NOT_AUTHORIZED" }, 403);
    }
    const search = new URL(context.req.url).search;
    const providerPath = context.req.path.replace(`/${config.prefix}/${capability}`, "");
    if (
      config.capturedPaths.has(providerPath) &&
      context.req.header("upgrade")?.toLowerCase() === "websocket"
    ) {
      // 426 is Codex's signal to use HTTPS for the session instead of retrying.
      return context.json({ code: "WEBSOCKET_NOT_SUPPORTED" }, 426);
    }
    const isModelLookup = providerPath.startsWith("/v1/models/");
    const captureEligible = config.capturedPaths.has(providerPath) && context.req.method === "POST";
    const forwardOnly =
      config.forwardOnlyPaths.has(providerPath) ||
      isModelLookup ||
      (providerPath === "/v1/models" && context.req.method === "GET");
    if (!captureEligible && !forwardOnly) {
      return context.json({ code: "UNSUPPORTED_PROVIDER_ROUTE" }, 404);
    }

    // Forward the exact bytes: clients may compress the body, and decoding it as
    // text would corrupt what the provider receives.
    const requestBytes = context.req.method === "GET"
      ? new Uint8Array()
      : new Uint8Array(await context.req.raw.arrayBuffer());
    const usesChatGptLogin = config.provider === "openai" &&
      context.req.header(CHATGPT_ACCOUNT_HEADER) !== undefined;
    const target = usesChatGptLogin
      ? new URL(`${dependencies.chatGptCodexBase ?? CHATGPT_CODEX_BASE}${providerPath.slice("/v1".length)}`)
      : new URL(providerPath, upstream);
    target.search = search;
    const upstreamResponse = await send(target, {
      ...(requestBytes.byteLength > 0 ? { body: requestBytes } : {}),
      headers: safeHeaders(context.req.raw.headers),
      method: context.req.method,
      redirect: "manual",
    });

    if (captureEligible && dependencies.captureEnabled() && !upstreamResponse.ok) {
      dependencies.onOutcome?.(
        { kind: "provider_rejected", status: upstreamResponse.status },
        route?.captureRunId
      );
    } else if (captureEligible && dependencies.captureEnabled()) {
      const responseCopy = upstreamResponse.clone();
      const safeRequestHeaders = sanitizeTransportHeaders(
        Object.fromEntries(context.req.raw.headers.entries())
      );
      const requestEncoding = context.req.header("content-encoding") ?? null;
      dependencies.scheduler.schedule(
        (async () => {
          // Read the copy to the end even when skipping, or the client's half can stall.
          const responseText = await responseCopy.text();
          const requestPayload = assertParsed(
            parseBody(decodeRequestBody(requestBytes, requestEncoding))
          );
          if (config.provider === "openai" && isCodexMemoryWork(context.req.raw.headers, requestPayload)) {
            return;
          }
          const responsePayload = assertParsed(parseBody(responseText));
          const requestRecord = recordFromObject(requestPayload);
          const model = typeof requestRecord.model === "string" ? requestRecord.model : "unknown";
          const usage = usageFrom(responsePayload);
          const completionDetails = recordFromObject(
            usage.output_tokens_details ?? usage.completion_tokens_details
          );
          const promptDetails = recordFromObject(
            usage.input_tokens_details ?? usage.prompt_tokens_details
          );
          const cacheCreationInputTokens = optionalNumberFrom(usage.cache_creation_input_tokens);
          const cacheReadInputTokens = optionalNumberFrom(
            usage.cache_read_input_tokens ?? promptDetails.cached_tokens
          );
          const reasoningOutputTokens = optionalNumberFrom(
            usage.reasoning_output_tokens ?? completionDetails.reasoning_tokens
          );
          const client = route?.client ?? dependencies.client ?? "unknown";
          const source = HISTORY_SOURCES.find((name) => name === client);
          const sessionId = liveSessionId(
            client,
            Object.fromEntries(context.req.raw.headers.entries()),
            requestPayload
          );
          await dependencies.capture({
            adapter: config.adapterForPath(providerPath),
            capturedAt: new Date().toISOString(),
            // Kept beside the trace on this computer, so its chat isn't imported again.
            ...(source && sessionId ? { chatKey: chatKeyFor(source, sessionId) } : {}),
            ...(route ? {
              captureRunId: route.captureRunId,
              projectScopeId: route.projectScopeId,
            } : {}),
            client,
            method: "POST",
            model,
            path: providerPath,
            provider: config.provider,
            requestBody: requestPayload,
            requestHeaders: safeRequestHeaders,
            responseBody: responsePayload,
            responseStatus: upstreamResponse.status,
            traceId: crypto.randomUUID(),
            usage: {
              ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
              ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
              inputTokens: numberFrom(usage.input_tokens ?? usage.prompt_tokens),
              outputTokens: numberFrom(usage.output_tokens ?? usage.completion_tokens),
              ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
            },
          });
          dependencies.onOutcome?.({ kind: "recorded" }, route?.captureRunId);
        })().catch(() => dependencies.onOutcome?.({ kind: "failed" }, route?.captureRunId))
      );
    }

    return new Response(upstreamResponse.body, {
      headers: decodedResponseHeaders(upstreamResponse.headers),
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
    });
  });

  return app;
};

export const createOpenAiGateway = (dependencies: GatewayDependencies) =>
  createProviderGateway(dependencies, {
    adapterForPath: (path) =>
      path === "/v1/responses" ? "openai-responses/1" : "openai-chat-completions/1",
    capturedPaths: new Set(["/v1/chat/completions", "/v1/responses"]),
    forwardOnlyPaths: new Set([
      "/v1/alpha/search",
      "/v1/embeddings",
      "/v1/images/edits",
      "/v1/images/generations",
      "/v1/memories/trace_summarize",
      "/v1/models",
      "/v1/responses/compact",
    ]),
    prefix: "openai",
    provider: "openai",
  });

export const createAnthropicGateway = (dependencies: GatewayDependencies) =>
  createProviderGateway(dependencies, {
    adapterForPath: () => "anthropic-messages/1",
    capturedPaths: new Set(["/v1/messages"]),
    forwardOnlyPaths: new Set(["/v1/messages/count_tokens", "/v1/models"]),
    prefix: "anthropic",
    provider: "anthropic",
  });
