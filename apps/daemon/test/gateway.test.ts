import { describe, expect, test } from "bun:test";
import { zstdCompressSync } from "node:zlib";

import type { ObservedProviderExchange } from "@traice/domain";

import {
  type CallOutcome,
  createAnthropicGateway,
  createGatewayScheduler,
  createOpenAiGateway,
} from "../src/gateway";

describe("OpenAI-compatible fixed-upstream gateway", () => {
  test("binds captures to the project-scoped route context", async () => {
    const scheduler = createGatewayScheduler();
    const captures: ObservedProviderExchange[] = [];
    const app = createOpenAiGateway({
      capture: async (exchange) => {
        captures.push(exchange);
      },
      captureEnabled: () => true,
      fetchUpstream: async () => new Response(JSON.stringify({ usage: {} })),
      resolveRoute: async (token) => token === "scoped-token" ? {
        captureRunId: "22222222-2222-4222-8222-222222222222",
        client: "codex",
        expiresAt: "2030-01-01T00:00:00.000Z",
        projectScopeId: "33333333-3333-4333-8333-333333333333",
        providers: ["openai"],
        routeId: "11111111-1111-4111-8111-111111111111",
      } : undefined,
      scheduler,
      upstreamOrigin: "https://api.openai.com",
    });
    const response = await app.request("http://127.0.0.1/openai/scoped-token/v1/responses", {
      body: JSON.stringify({ model: "gpt-test" }),
      method: "POST",
    });
    await scheduler.drain();

    expect(response.status).toBe(200);
    expect(captures[0]).toMatchObject({
      captureRunId: "22222222-2222-4222-8222-222222222222",
      client: "codex",
      projectScopeId: "33333333-3333-4333-8333-333333333333",
    });
  });

  test("preserves provider response and captures an eligible synthetic exchange", async () => {
    const scheduler = createGatewayScheduler();
    const captures: ObservedProviderExchange[] = [];
    let upstreamRequest: Request | undefined;
    const app = createOpenAiGateway({
      adapterCapability: "local-capability",
      capture: async (exchange) => {
        captures.push(exchange);
      },
      captureEnabled: () => true,
      client: "codex",
      fetchUpstream: async (input, init) => {
        upstreamRequest = new Request(input, init);
        return new Response(
          'data: {"type":"response.completed","response":{"id":"synthetic"},"usage":{"input_tokens":2,"output_tokens":3}}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" }, status: 200 }
        );
      },
      scheduler,
      upstreamOrigin: "https://api.openai.com",
    });
    const response = await app.request(
      "http://127.0.0.1/openai/local-capability/v1/responses",
      {
        body: JSON.stringify({ input: "synthetic", model: "gpt-test", stream: true }),
        headers: { authorization: "Bearer provider-secret", "content-type": "application/json" },
        method: "POST",
      }
    );
    const body = await response.text();
    await scheduler.drain();

    expect(response.status).toBe(200);
    expect(body).toContain("response.completed");
    expect(upstreamRequest?.url).toBe("https://api.openai.com/v1/responses");
    expect(upstreamRequest?.headers.get("authorization")).toBe("Bearer provider-secret");
    expect(captures).toHaveLength(1);
    expect(captures[0]?.path).toBe("/v1/responses");
  });

  test("fails open for provider forwarding when persistence fails", async () => {
    const scheduler = createGatewayScheduler();
    const app = createOpenAiGateway({
      adapterCapability: "local-capability",
      capture: async () => {
        throw new Error("synthetic persistence failure");
      },
      captureEnabled: () => true,
      client: "codex",
      fetchUpstream: async () => new Response(JSON.stringify({ id: "provider-response" })),
      scheduler,
      upstreamOrigin: "https://api.openai.com",
    });
    const response = await app.request(
      "http://127.0.0.1/openai/local-capability/v1/chat/completions",
      {
        body: JSON.stringify({ messages: [], model: "gpt-test" }),
        headers: { authorization: "Bearer provider-secret", "content-type": "application/json" },
        method: "POST",
      }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "provider-response" });
    await scheduler.drain();
  });

  test("rejects unknown capabilities and arbitrary provider paths", async () => {
    const scheduler = createGatewayScheduler();
    const app = createOpenAiGateway({
      adapterCapability: "local-capability",
      capture: async () => undefined,
      captureEnabled: () => true,
      client: "codex",
      fetchUpstream: async () => new Response("unexpected"),
      scheduler,
      upstreamOrigin: "https://api.openai.com",
    });
    expect(
      (await app.request("http://127.0.0.1/openai/wrong/v1/responses", { method: "POST" })).status
    ).toBe(401);
    expect(
      (
        await app.request("http://127.0.0.1/openai/local-capability/v1/files", {
          method: "POST",
        })
      ).status
    ).toBe(404);
  });
});

describe("telling a live recording and a saved chat apart", () => {
  test("gives a recording the same code as the chat in the tool's own history", async () => {
    const { chatKeyFor } = await import("@traice/chat-history/chat-key");
    const session = "0b7e1516-28ae-4d2a-a6ab-f7158809cf4f";
    const record = async (client: "codex" | "opencode", headers: Record<string, string>, body: object) => {
      const scheduler = createGatewayScheduler();
      const captures: ObservedProviderExchange[] = [];
      const app = createOpenAiGateway({
        capture: async (exchange) => { captures.push(exchange); },
        captureEnabled: () => true,
        client,
        fetchUpstream: async () => Response.json({ usage: {} }),
        resolveRoute: async () => ({
          captureRunId: crypto.randomUUID(),
          client,
          expiresAt: "2030-01-01T00:00:00.000Z",
          projectScopeId: crypto.randomUUID(),
          providers: ["openai"],
          routeId: crypto.randomUUID(),
        }),
        scheduler,
        upstreamOrigin: "https://api.openai.com",
      });
      await app.request("http://127.0.0.1/openai/any/v1/responses", {
        body: JSON.stringify({ model: "gpt-test", ...body }),
        headers,
        method: "POST",
      });
      await scheduler.drain();
      return captures[0];
    };
    expect((await record("codex", {}, { prompt_cache_key: session }))?.chatKey).toBe(chatKeyFor("codex", session));
    expect((await record("opencode", { "x-opencode-session": "ses_1234567890" }, {}))?.chatKey)
      .toBe(chatKeyFor("opencode", "ses_1234567890"));
    // Nothing is guessed when the tool doesn't say.
    expect((await record("codex", {}, {}))?.chatKey).toBeUndefined();
  });
});

describe("Anthropic fixed-upstream gateway", () => {
  test("removes upstream compression metadata after Bun decodes the response body", async () => {
    const scheduler = createGatewayScheduler();
    const app = createAnthropicGateway({
      adapterCapability: "anthropic-local-capability",
      capture: async () => undefined,
      captureEnabled: () => true,
      client: "claude-code",
      fetchUpstream: async () => new Response("decoded provider response", {
        headers: {
          "content-encoding": "gzip",
          "content-length": "42",
          "content-type": "application/json",
        },
      }),
      scheduler,
      upstreamOrigin: "https://api.anthropic.com",
    });
    const response = await app.request(
      "http://127.0.0.1/anthropic/anthropic-local-capability/v1/messages",
      {
        body: JSON.stringify({ messages: [], model: "claude-test" }),
        method: "POST",
      }
    );

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(await response.text()).toBe("decoded provider response");
    await scheduler.drain();
  });

  test("preserves Messages streaming and captures sanitised usage", async () => {
    const scheduler = createGatewayScheduler();
    const captures: ObservedProviderExchange[] = [];
    let forwarded: Request | undefined;
    const app = createAnthropicGateway({
      adapterCapability: "anthropic-local-capability",
      capture: async (exchange) => {
        captures.push(exchange);
      },
      captureEnabled: () => true,
      client: "claude-code",
      fetchUpstream: async (input, init) => {
        forwarded = new Request(input, init);
        return new Response(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"cache_creation_input_tokens":2,"cache_read_input_tokens":3,"input_tokens":7,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
          { headers: { "content-type": "text/event-stream" }, status: 200 }
        );
      },
      scheduler,
      upstreamOrigin: "https://api.anthropic.com",
    });
    const response = await app.request(
      "http://127.0.0.1/anthropic/anthropic-local-capability/v1/messages",
      {
        body: JSON.stringify({ messages: [{ content: "synthetic", role: "user" }], model: "claude-test", stream: true }),
        headers: {
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          "x-api-key": "provider-secret",
        },
        method: "POST",
      }
    );
    await response.text();
    await scheduler.drain();

    expect(forwarded?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(forwarded?.headers.get("x-api-key")).toBe("provider-secret");
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      adapter: "anthropic-messages/1",
      model: "claude-test",
      provider: "anthropic",
      usage: {
        cacheCreationInputTokens: 2,
        cacheReadInputTokens: 3,
        inputTokens: 7,
        outputTokens: 4,
      },
    });
    expect(captures[0]?.requestHeaders).not.toHaveProperty("x-api-key");
  });
});

describe("Codex signed in with ChatGPT", () => {
  const request = JSON.stringify({ input: "synthetic", model: "gpt-test", stream: true });
  const setup = (respond: () => Response) => {
    const scheduler = createGatewayScheduler();
    const captures: ObservedProviderExchange[] = [];
    const outcomes: CallOutcome[] = [];
    const forwarded: { body: Uint8Array; headers: Headers; url: string }[] = [];
    const app = createOpenAiGateway({
      adapterCapability: "local-capability",
      capture: async (exchange) => {
        captures.push(exchange);
      },
      captureEnabled: () => true,
      client: "codex",
      fetchUpstream: async (input, init) => {
        const sent = new Request(input, init);
        forwarded.push({
          body: new Uint8Array(await sent.clone().arrayBuffer()),
          headers: sent.headers,
          url: sent.url,
        });
        return respond();
      },
      onOutcome: (outcome) => {
        outcomes.push(outcome);
      },
      scheduler,
      upstreamOrigin: "https://api.openai.com",
    });
    return { app, captures, forwarded, outcomes, scheduler };
  };
  const base = "http://127.0.0.1/openai/local-capability/v1";
  const login = { authorization: "Bearer chatgpt-session", "chatgpt-account-id": "account" };

  test("forwards the compressed bytes untouched to the ChatGPT backend and records the decoded call", async () => {
    const { app, captures, forwarded, outcomes, scheduler } = setup(() => new Response(
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":9,"input_tokens_details":{"cached_tokens":4},"output_tokens":5,"output_tokens_details":{"reasoning_tokens":2}}}}\n\n'
    ));
    const compressed = new Uint8Array(zstdCompressSync(request));
    const response = await app.request(`${base}/responses?trace=1`, {
      body: compressed,
      headers: { ...login, "content-encoding": "zstd", "content-type": "application/json" },
      method: "POST",
    });
    await response.text();
    await scheduler.drain();

    expect(forwarded[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses?trace=1");
    expect(forwarded[0]?.body).toEqual(compressed);
    expect(forwarded[0]?.headers.get("content-encoding")).toBe("zstd");
    expect(captures[0]).toMatchObject({
      model: "gpt-test",
      path: "/v1/responses",
      requestBody: { input: "synthetic" },
      usage: { cacheReadInputTokens: 4, inputTokens: 9, outputTokens: 5, reasoningOutputTokens: 2 },
    });
    expect(outcomes).toEqual([{ kind: "recorded" }]);
  });

  test("keeps API-key calls on the OpenAI API", async () => {
    const { app, forwarded, scheduler } = setup(() => new Response("{}"));
    await app.request(`${base}/responses`, {
      body: request,
      headers: { authorization: "Bearer sk-synthetic" },
      method: "POST",
    });
    await scheduler.drain();
    expect(forwarded[0]?.url).toBe("https://api.openai.com/v1/responses");
  });

  test("answers a WebSocket attempt with 426 so Codex switches to HTTPS", async () => {
    const { app, forwarded } = setup(() => new Response("{}"));
    const response = await app.request(`${base}/responses`, {
      headers: { ...login, upgrade: "websocket" },
    });
    expect(response.status).toBe(426);
    expect(forwarded).toHaveLength(0);
  });

  test("reports a refused call and an unreadable reply instead of recording them", async () => {
    const refused = setup(() => new Response("{}", { status: 401 }));
    expect((await refused.app.request(`${base}/responses`, { body: request, headers: login, method: "POST" })).status).toBe(401);
    await refused.scheduler.drain();
    expect(refused.captures).toHaveLength(0);
    expect(refused.outcomes).toEqual([{ kind: "provider_rejected", status: 401 }]);

    const unreadable = setup(() => new Response("data: THIS IS NOT JSON\n\n"));
    await unreadable.app.request(`${base}/responses`, { body: request, headers: login, method: "POST" });
    await unreadable.scheduler.drain();
    expect(unreadable.captures).toHaveLength(0);
    expect(unreadable.outcomes).toEqual([{ kind: "failed" }]);
  });

  test("forwards Codex's own memory calls without recording them", async () => {
    const prompt = "## Memory Writing Agent: Phase 2 (Consolidation)\n\nnotes from another project";
    const send = async (body: unknown, headers: Record<string, string> = {}) => {
      const { app, captures, forwarded, outcomes, scheduler } = setup(() => new Response("{}"));
      await app.request(`${base}/responses`, {
        body: JSON.stringify(body),
        headers: { ...login, ...headers },
        method: "POST",
      });
      await scheduler.drain();
      return { forwarded: forwarded.length, outcomes: outcomes.length, recorded: captures.length };
    };
    const skipped = { forwarded: 1, outcomes: 0, recorded: 0 };
    const message = { content: [{ text: prompt, type: "input_text" }], role: "user", type: "message" };
    expect(await send({ input: "hi", model: "gpt-test" }, { "x-openai-memgen-request": "true" })).toEqual(skipped);
    expect(await send({ input: [message], model: "gpt-test" })).toEqual(skipped);
    expect(await send({ input: "hi", instructions: prompt, model: "gpt-test" })).toEqual(skipped);
    // A session that merely reads that prompt from a file is still the user's work.
    expect(await send({
      input: [{ call_id: "c1", output: prompt, type: "function_call_output" }],
      model: "gpt-test",
    })).toEqual({ forwarded: 1, outcomes: 1, recorded: 1 });
  });
});
