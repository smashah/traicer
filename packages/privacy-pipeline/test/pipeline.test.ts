import { describe, expect, test } from "bun:test";

import type { CapturePolicyV1, ObservedProviderExchange } from "@traice/domain";

import {
  canonicalJson,
  containsKnownSecret,
  createChatRedactor,
  redactExchange,
  stripTransportSecrets,
} from "../src";

const policy: CapturePolicyV1 = {
  allowedMethods: ["POST"],
  allowedPaths: ["/v1/responses"],
  capturePolicyId: "policy-test",
  pipelineVersion: "otel-genai/1",
  policyVersion: "policy/1",
  redactionProfile: "strict-default",
  schema: "traice.capture-policy/1",
  successfulResponsesOnly: true,
};

const observed: ObservedProviderExchange = {
  adapter: "openai-responses/1",
  capturedAt: "2026-07-13T12:00:00.000Z",
  client: "codex",
  method: "POST",
  model: "gpt-test",
  path: "/v1/responses",
  provider: "openai",
  requestBody: {
    authorization: "sk-this-must-go",
    input: "email me at seller@example.com using sk-abcdefghijklmnop",
  },
  requestHeaders: { Authorization: "Bearer provider-secret", "content-type": "application/json" },
  responseBody: {
    id: "resp_fixture",
    model: "gpt-test-2026-08-01",
    output: [{
      content: [{ text: "safe synthetic response", type: "output_text" }],
      role: "assistant",
      type: "message",
    }],
    status: "completed",
  },
  responseStatus: 200,
  traceId: "trace-test",
  usage: { inputTokens: 4, outputTokens: 3 },
};

describe("privacy pipeline", () => {
  test("strips transport credentials before capture values are built", () => {
    expect(stripTransportSecrets(observed.requestHeaders)).toEqual({
      "content-type": "application/json",
    });
  });

  test("redacts structured and string secrets before deterministic canonicalisation", () => {
    const first = redactExchange(observed, policy);
    const second = redactExchange(observed, policy);
    const encoded = canonicalJson(first.trace);

    expect(canonicalJson(second.trace)).toBe(encoded);
    expect(encoded).not.toContain("provider-secret");
    expect(encoded).not.toContain("seller@example.com");
    expect(encoded).not.toContain("sk-abcdefghijklmnop");
    expect(containsKnownSecret(encoded)).toBe(false);
    expect(first.report.replacements).toEqual({
      EMAIL: 1,
      OPENAI_KEY: 1,
      SECRET_FIELD: 1,
    });
  });

  test("maps a provider exchange to the OTel GenAI canonical span and survives a JSON round trip byte-for-byte", () => {
    const rich = redactExchange({
      ...observed,
      requestBody: {
        input: [{
          content: [{ text: "Weather in Paris?", type: "input_text" }],
          role: "user",
          type: "message",
        }],
        instructions: "Use tools when needed",
        model: "gpt-test",
        stream: false,
        temperature: 0.25,
        tools: [{
          description: "Get weather",
          name: "get_weather",
          parameters: { properties: { city: { type: "string" } }, type: "object" },
          type: "function",
        }],
      },
    }, policy).trace;
    const first = canonicalJson(rich);
    const second = canonicalJson(redactExchange({
      ...observed,
      requestBody: {
        input: [{
          content: [{ text: "Weather in Paris?", type: "input_text" }],
          role: "user",
          type: "message",
        }],
        instructions: "Use tools when needed",
        model: "gpt-test",
        stream: false,
        temperature: 0.25,
        tools: [{
          description: "Get weather",
          name: "get_weather",
          parameters: { properties: { city: { type: "string" } }, type: "object" },
          type: "function",
        }],
      },
    }, policy).trace);

    expect(rich).toMatchObject({
      schema: "traice.otel-genai.trace/1",
      schemaUrl: "https://opentelemetry.io/schemas/gen-ai-dev/1.42.0-dev",
      semconvCommit: "b694ec35855d8eccfacd5b09e4b72a808b363038",
      span: {
        attributes: {
          "gen_ai.input.messages": [{
            parts: [{ content: "Weather in Paris?", type: "text" }],
            role: "user",
          }],
          "gen_ai.operation.name": "chat",
          "gen_ai.output.messages": [{
            finish_reason: "stop",
            parts: [{ content: "safe synthetic response", type: "text" }],
            role: "assistant",
          }],
          "gen_ai.provider.name": "openai",
          "gen_ai.request.model": "gpt-test",
          "gen_ai.request.stream": false,
          "gen_ai.request.temperature": 0.25,
          "gen_ai.response.finish_reasons": ["stop"],
          "gen_ai.response.id": "resp_fixture",
          "gen_ai.response.model": "gpt-test-2026-08-01",
          "gen_ai.tool.definitions": [{
            description: "Get weather",
            name: "get_weather",
            parameters: { properties: { city: { type: "string" } }, type: "object" },
            type: "function",
          }],
          "gen_ai.usage.input_tokens": 4,
          "gen_ai.usage.output_tokens": 3,
          "openai.api.type": "responses",
        },
        kind: "CLIENT",
        name: "chat gpt-test",
      },
      traice: {
        adapter: "openai-responses/1",
        pipelineVersion: "otel-genai/1",
        provenance: "provider_exchange",
        traceId: "trace-test",
      },
    });
    expect(second).toBe(first);
    expect(canonicalJson(JSON.parse(first))).toBe(first);
  });

  test("maps Anthropic messages, tool calls, finish reason, and detailed token usage", () => {
    const trace = redactExchange({
      ...observed,
      adapter: "anthropic-messages/1",
      model: "claude-test",
      path: "/v1/messages",
      provider: "anthropic",
      requestBody: {
        messages: [{
          content: [{ content: "sunny", tool_use_id: "tool-1", type: "tool_result" }],
          role: "user",
        }],
        model: "claude-test",
        system: "Use the weather tool",
        tools: [{
          description: "Get weather",
          input_schema: { properties: { city: { type: "string" } }, type: "object" },
          name: "get_weather",
        }],
      },
      responseBody: {
        content: [{ id: "tool-1", input: { city: "Paris" }, name: "get_weather", type: "tool_use" }],
        id: "msg_fixture",
        model: "claude-test-20260801",
        stop_reason: "tool_use",
      },
      usage: {
        cacheCreationInputTokens: 2,
        cacheReadInputTokens: 3,
        inputTokens: 8,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      },
    }, { ...policy, allowedPaths: ["/v1/messages"] }).trace;

    expect(trace.span.attributes).toMatchObject({
      "gen_ai.input.messages": [{
        parts: [{ id: "tool-1", response: "sunny", type: "tool_call_response" }],
        role: "tool",
      }],
      "gen_ai.output.messages": [{
        finish_reason: "tool_use",
        parts: [{ arguments: { city: "Paris" }, id: "tool-1", name: "get_weather", type: "tool_call" }],
        role: "assistant",
      }],
      "gen_ai.provider.name": "anthropic",
      "gen_ai.response.finish_reasons": ["tool_use"],
      "gen_ai.response.model": "claude-test-20260801",
      "gen_ai.system_instructions": [{ content: "Use the weather tool", type: "text" }],
      "gen_ai.tool.definitions": [{ name: "get_weather", type: "function" }],
      "gen_ai.usage.cache_creation.input_tokens": 2,
      "gen_ai.usage.cache_read.input_tokens": 3,
      "gen_ai.usage.reasoning.output_tokens": 1,
    });
  });

  test("preserves one finish reason per output choice, including duplicates", () => {
    const trace = redactExchange({
      ...observed,
      adapter: "openai-chat-completions/1",
      responseBody: {
        choices: [
          { finish_reason: "stop", message: { content: "first", role: "assistant" } },
          { finish_reason: "stop", message: { content: "second", role: "assistant" } },
        ],
      },
    }, policy).trace;

    expect(trace.span.attributes["gen_ai.response.finish_reasons"]).toEqual(["stop", "stop"]);
  });

  test("maps OpenAI Chat tool results to tool-call response parts", () => {
    const trace = redactExchange({
      ...observed,
      adapter: "openai-chat-completions/1",
      requestBody: {
        messages: [{ content: "sunny", role: "tool", tool_call_id: "call-1" }],
        model: "gpt-test",
      },
    }, policy).trace;

    expect(trace.span.attributes["gen_ai.input.messages"]).toEqual([{
      parts: [{ id: "call-1", response: "sunny", type: "tool_call_response" }],
      role: "tool",
    }]);
  });

  test("redacts the model before it enters canonical bytes", () => {
    const trace = redactExchange({
      ...observed,
      model: "sk-abcdefghijklmnop",
      requestBody: { input: "safe" },
    }, policy).trace;

    const encoded = canonicalJson(trace);
    expect(encoded).not.toContain("sk-abcdefghijklmnop");
    expect(trace.span.attributes["gen_ai.request.model"]).toBe("<REDACTED:OPENAI_KEY:1>");
  });

  test("rejects a policy carrying a different canonical pipeline marker", () => {
    expect(() => redactExchange(observed, {
      ...policy,
      pipelineVersion: "wrong/1",
    } as unknown as CapturePolicyV1)).toThrow("pipeline marker");
  });

  test("rejects capture outside the exact method/path policy", () => {
    expect(() => redactExchange({ ...observed, path: "/v1/files" }, policy)).toThrow(
      "Capture policy rejected"
    );
  });

  test("puts only opaque project and run identifiers in scoped traces", () => {
    const scoped = redactExchange({
      ...observed,
      captureRunId: "22222222-2222-4222-8222-222222222222",
      projectScopeId: "33333333-3333-4333-8333-333333333333",
    }, policy).trace;
    expect(scoped).toMatchObject({
      schema: "traice.otel-genai.trace/1",
      traice: {
        captureRunId: "22222222-2222-4222-8222-222222222222",
        projectScopeId: "33333333-3333-4333-8333-333333333333",
      },
    });
  });

  test("rejects a partial scoped context", () => {
    expect(() => redactExchange({
      ...observed,
      projectScopeId: "33333333-3333-4333-8333-333333333333",
    }, policy)).toThrow("requires both");
  });

  test("rejects provider errors when inventory is restricted to successful responses", () => {
    expect(() => redactExchange({ ...observed, responseStatus: 429 }, policy)).toThrow(
      "Capture policy rejected"
    );
  });
});

describe("secret detection", () => {
  test("puts back only the text around a secret, and nothing else", () => {
    const { message } = createChatRedactor().redact({
      parts: [{ content: "first line\nDB_PASSWORD=hunter-two-9\nAuthorization: Bearer abcdefghijklmnop1234\nend", type: "text" }],
      role: "user",
    });
    expect(message.parts[0]?.content).toBe(
      "first line\nDB_PASSWORD=<REDACTED:SECRET_VALUE:1>\nAuthorization: Bearer <REDACTED:AUTHORIZATION:1>\nend"
    );
  });

  const capture = (requestBody: unknown) => redactExchange({ ...observed, requestBody }, policy);
  const fake = "a1B2c3D4".repeat(5);
  // Assembled at run time so secret scanners do not flag this file.
  const secrets: Readonly<Record<string, readonly [text: string, secret: string]>> = {
    "authorization header": [`curl -H 'Authorization: Bearer ${fake}'`, fake],
    "camelCase JSON in a string": [`{"apiKey":"${fake}"}`, fake],
    "env file line": ["DB_PASSWORD=hunter2hunter2", "hunter2hunter2"],
    "escaped JSON in a string": [String.raw`{\"password\":\"hunter2hunter2\"}`, "hunter2hunter2"],
    "AWS secret": [`AWS_SECRET_ACCESS_KEY=${fake}/x+y`, fake],
    "GitHub classic token": [`ghp_${fake}`, fake],
    "GitHub fine-grained token": [`github_pat_${fake}`, fake],
    "GitLab token": [`glpat-${fake}`, fake],
    "Google key": [`AIza${fake}`, fake],
    "npm token": [`npm_${fake}`, fake],
    "quoted code literal": [`const password = "hunter2hunter2";`, "hunter2hunter2"],
    "Redis URL": ["redis://user:hunter2hunter2@cache.internal:6379", "hunter2hunter2"],
    "Slack token": [`xoxb-1234567890-${fake}`, fake],
    "Stripe key": [`sk_${"live"}_${fake}`, fake],
  };

  for (const [name, [text, secret]] of Object.entries(secrets)) {
    test(`removes a secret written as: ${name}`, () => {
      const { trace } = capture({
        input: [
          { content: [{ text, type: "input_text" }], role: "user", type: "message" },
          { call_id: "call_1", output: text, type: "function_call_output" },
          { arguments: JSON.stringify({ note: text }), call_id: "call_2", name: "run", type: "function_call" },
        ],
        model: "gpt-test",
      });
      expect(canonicalJson(trace)).not.toContain(secret);
    });
  }

  test("removes sensitive fields inside serialised tool arguments and keeps them valid JSON", () => {
    const { trace } = capture({
      input: [{
        arguments: JSON.stringify({ password: "hunter2", path: "a.ts" }),
        call_id: "call_1",
        name: "login",
        type: "function_call",
      }],
      model: "gpt-test",
    });
    expect(trace.span.attributes["gen_ai.input.messages"]?.[0]?.parts[0]?.arguments).toEqual({
      password: "<REDACTED:SECRET_VALUE:1>",
      path: "a.ts",
    });
  });

  test("leaves ordinary code that mentions tokens and passwords alone", () => {
    const code = [
      "const maxTokens = 4096;",
      "function login(password: string, token?: Uint8Array) {}",
      "const token = await getToken(user);",
      "const key = process.env.API_KEY;",
      "TOKEN=$OTHER_TOKEN",
      "API_KEY=process.env.KEY",
      "MAX_TOKENS=200000",
      "see https://example.com:8080/docs?token_count=3",
      'type Secret = { password: "" };',
    ].join("\n");
    const { report, trace } = capture({
      input: [{ content: [{ text: code, type: "input_text" }], role: "user", type: "message" }],
      model: "gpt-test",
    });
    expect(trace.span.attributes["gen_ai.input.messages"]?.[0]?.parts[0]?.content).toBe(code);
    expect(report.replacements).toEqual({});
  });

  test("removes the identifiers Codex sends about the install, thread and repository", () => {
    const { trace } = capture({
      client_metadata: { "x-codex-turn-metadata": "git@github.com:seller/private.git" },
      input: "hi",
      model: "gpt-test",
      prompt_cache_key: "thread-identifier",
    });
    const encoded = canonicalJson(trace);
    expect(encoded).not.toContain("seller/private");
    expect(encoded).not.toContain("thread-identifier");
  });

  test("masks the home folder name but keeps paths comparable", () => {
    const { trace } = capture({
      input: String.raw`/Users/janedoe/app/a.ts /Users/janedoe/app C:\Users\janedoe\app /tmp/-Users-janedoe-app /Users/Shared/x https://example.com/home/page`,
      model: "gpt-test",
    });
    expect(trace.span.attributes["gen_ai.input.messages"]?.[0]?.parts[0]?.content).toBe(
      String.raw`/Users/<REDACTED:HOME_USER>/app/a.ts /Users/<REDACTED:HOME_USER>/app C:\Users\<REDACTED:HOME_USER>\app /tmp/-Users-<REDACTED:HOME_USER>-app /Users/Shared/x https://example.com/home/page`
    );
  });

  test("handles large opaque payloads quickly", () => {
    const started = performance.now();
    capture({ input: "aB3-_x.".repeat(150_000), model: "gpt-test" });
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("Codex Responses items", () => {
  test("keeps who said and did what", () => {
    const { trace } = redactExchange({
      ...observed,
      requestBody: {
        input: [
          { role: "developer", tools: [
            { format: { type: "grammar" }, name: "exec", type: "custom" },
            { name: "agents", tools: [{ name: "spawn_agent", type: "function" }], type: "namespace" },
          ], type: "additional_tools" },
          { content: [{ text: "Rules", type: "input_text" }], role: "developer", type: "message" },
          { content: [{ text: "Fix it", type: "input_text" }], role: "user", type: "message" },
          { encrypted_content: "opaque", summary: [], type: "reasoning" },
          { call_id: "c1", input: "*** Begin Patch", name: "apply_patch", type: "custom_tool_call" },
          { call_id: "c1", output: "patched", type: "custom_tool_call_output" },
          { arguments: '{"cmd":"ls"}', call_id: "c2", name: "exec_command", type: "function_call" },
          { call_id: "c2", output: "a.txt", type: "function_call_output" },
          { action: { command: ["ls"], type: "exec" }, call_id: "c3", type: "local_shell_call" },
        ],
        model: "gpt-test",
      },
    }, policy);
    const attributes = trace.span.attributes;
    expect(attributes["gen_ai.tool.definitions"]?.map(({ name }) => name)).toEqual(["exec", "spawn_agent"]);
    expect(attributes["gen_ai.input.messages"]).toEqual([
      { parts: [{ content: "Rules", type: "text" }], role: "system" },
      { parts: [{ content: "Fix it", type: "text" }], role: "user" },
      { parts: [{ arguments: "*** Begin Patch", id: "c1", name: "apply_patch", type: "tool_call" }], role: "assistant" },
      { parts: [{ id: "c1", response: "patched", type: "tool_call_response" }], role: "tool" },
      { parts: [{ arguments: { cmd: "ls" }, id: "c2", name: "exec_command", type: "tool_call" }], role: "assistant" },
      { parts: [{ id: "c2", response: "a.txt", type: "tool_call_response" }], role: "tool" },
      { parts: [{ arguments: { command: ["ls"], type: "exec" }, id: "c3", name: "local_shell", type: "tool_call" }], role: "assistant" },
    ]);
  });

  test("rebuilds the output from streamed items when the final response has none", () => {
    const { trace } = redactExchange({
      ...observed,
      responseBody: { events: [
        { response: { id: "r1" }, type: "response.created" },
        { item: { call_id: "c1", input: "ls", name: "exec", type: "custom_tool_call" }, type: "response.output_item.done" },
        { response: { id: "r1", output: [], status: "completed" }, type: "response.completed" },
      ] },
    }, policy);
    expect(trace.span.attributes["gen_ai.output.messages"]).toEqual([{
      finish_reason: "stop",
      parts: [{ arguments: "ls", id: "c1", name: "exec", type: "tool_call" }],
      role: "assistant",
    }]);
  });
});

describe("agent instructions", () => {
  const split = (requestBody: unknown) => redactExchange({ ...observed, requestBody }, policy);
  const marker = "<WITHHELD:AGENT_INSTRUCTIONS:1>";

  test("cuts Codex instruction files, memories and skill lists out of both copies of the request", () => {
    const memory = "## Memory\n\nYou have access to a memory folder. Jane leads infrastructure at Acme.";
    const skills = "<skills_instructions>\n- acme-deploy: ships Acme\n</skills_instructions>";
    const agents = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nAlways ask Jane. key ghp_" + "a1B2".repeat(9) + "\n</INSTRUCTIONS>";
    const { agentInstructions, trace } = split({
      input: [
        { content: [memory, skills].map((text) => ({ text, type: "input_text" })), role: "developer", type: "message" },
        { content: [{ text: agents, type: "input_text" }, { text: "Fix the login bug", type: "input_text" }], role: "user", type: "message" },
      ],
      model: "gpt-test",
    });
    const encoded = canonicalJson(trace);
    expect(encoded).not.toContain("Jane");
    expect(encoded).not.toContain("Acme");
    expect(encoded).toContain("Fix the login bug");
    expect(agentInstructions).toHaveLength(3);
    expect(agentInstructions[0]).toBe(memory);
    // Kept text has had its secrets removed too.
    expect(agentInstructions[2]).toContain("<REDACTED:GITHUB_TOKEN:1>");
    expect(trace.span.attributes["gen_ai.input.messages"]?.[0]?.parts[0]?.content).toBe(marker);
  });

  test("cuts Claude Code reminders that hold the user's files, and leaves other reminders", () => {
    const files = "<system-reminder>\n# claudeMd\nContents of /repo/CLAUDE.md (project instructions):\nJane owns billing\n</system-reminder>";
    const other = "<system-reminder>The task list is empty</system-reminder>";
    const { agentInstructions, trace } = split({
      messages: [{ content: [{ text: `${files}\n${other}\nFix it`, type: "text" }], role: "user" }],
      model: "claude-test",
    });
    expect(agentInstructions).toEqual([files]);
    expect(trace.span.attributes["gen_ai.input.messages"]?.[0]?.parts[0]?.content).toBe(`${marker}\n${other}\nFix it`);
  });

  test("cuts the files OpenCode appends to its system prompt", () => {
    const { agentInstructions, trace } = split({
      messages: [{ content: "You are opencode.\nInstructions from: /repo/AGENTS.md\nJane owns billing", role: "system" }],
      model: "gpt-test",
    });
    expect(agentInstructions).toEqual(["Instructions from: /repo/AGENTS.md\nJane owns billing"]);
    expect(canonicalJson(trace)).toContain(`You are opencode.\\n${marker}`);
  });

  test("leaves ordinary messages about instruction files alone", () => {
    const text = "Update AGENTS.md. Instructions from: the client are below\nAdd a ## Memory section";
    const { agentInstructions, trace } = split({ input: text, model: "gpt-test" });
    expect(agentInstructions).toEqual([]);
    expect(trace.span.attributes["gen_ai.input.messages"]?.[0]?.parts[0]?.content).toBe(text);
  });
});
