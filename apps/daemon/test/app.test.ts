import { describe, expect, test } from "bun:test";

import { makeCaptureControl } from "@traice/effect-runtime";

import { createControlApp } from "../src/app";

const token = "test-control-capability-000000000000";

describe("private control API", () => {
  test("reports degraded capture while the last call was not recorded", async () => {
    const calls = {
      failed: 0,
      lastProblem: { at: "2026-12-28T12:00:00.000Z", kind: "provider_rejected" as const, status: 401 },
      providerRejected: 1,
      recorded: 0,
    };
    const app = createControlApp({
      calls: () => calls,
      control: makeCaptureControl(),
      controlToken: token,
      databaseReady: () => true,
    });
    const response = await app.request("http://127.0.0.1/v1/health", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await response.json()).toMatchObject({ calls, captureStatus: "degraded" });
  });

  test("rejects requests without the sidecar capability", async () => {
    const app = createControlApp({ control: makeCaptureControl(), controlToken: token, databaseReady: () => true });
    const response = await app.request("http://127.0.0.1/v1/health");
    expect(response.status).toBe(401);
  });

  test("pauses persistence in one authenticated interaction", async () => {
    const app = createControlApp({ control: makeCaptureControl(), controlToken: token, databaseReady: () => true });
    const response = await app.request("http://127.0.0.1/v1/control/pause", {
      body: JSON.stringify({ reason: "privacy", scope: "all" }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ captureStatus: "paused", success: true });
  });

  test("issues and revokes a project-scoped capture route", async () => {
    const issued: unknown[] = [];
    const revoked: string[] = [];
    const app = createControlApp({
      control: makeCaptureControl(),
      controlToken: token,
      databaseReady: () => true,
      issueCaptureRoute: async (input) => {
        issued.push(input);
        return {
          expiresAt: "2030-01-01T00:00:00.000Z",
          routeId: "11111111-1111-4111-8111-111111111111",
          routeToken: "route-capability-that-must-not-be-logged",
        };
      },
      revokeCaptureRoute: async (routeId) => {
        revoked.push(routeId);
        return { calls: { failed: 0, providerRejected: 0, recorded: 2 }, revoked: true };
      },
    });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const response = await app.request("http://127.0.0.1/v1/capture-routes", {
      body: JSON.stringify({
        captureRunId: "22222222-2222-4222-8222-222222222222",
        client: "claude-code",
        projectScopeId: "33333333-3333-4333-8333-333333333333",
        providers: ["anthropic"],
        ttlSeconds: 600,
      }),
      headers,
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        expiresAt: "2030-01-01T00:00:00.000Z",
        routeId: "11111111-1111-4111-8111-111111111111",
        routeToken: "route-capability-that-must-not-be-logged",
      },
      success: true,
    });
    expect(issued).toHaveLength(1);

    const revoke = await app.request(
      "http://127.0.0.1/v1/capture-routes/11111111-1111-4111-8111-111111111111",
      { headers, method: "DELETE" }
    );
    expect(await revoke.json()).toEqual({
      calls: { failed: 0, providerRejected: 0, recorded: 2 },
      revoked: true,
      success: true,
    });
    expect(revoked).toEqual(["11111111-1111-4111-8111-111111111111"]);
  });

  test("returns content-free status, trace metadata and diagnostics", async () => {
    const app = createControlApp({
      control: makeCaptureControl(),
      controlToken: token,
      databaseReady: () => true,
      queueCounts: () => ({ committed: 4, pending: 2 }),
      traces: () => [{
        capturedAt: "2026-07-13T18:00:00.000Z",
        state: "committed",
        traceId: "safe-trace-id",
        updatedAt: "2026-07-13T18:00:01.000Z",
      }],
    });
    const authenticated = { authorization: `Bearer ${token}` };
    const status = await app.request("http://127.0.0.1/v1/status", { headers: authenticated });
    expect(await status.json()).toMatchObject({
      committedManifestCount: 4,
      queuedTraceCount: 2,
    });
    const traces = await app.request("http://127.0.0.1/v1/traces", { headers: authenticated });
    expect(await traces.json()).toEqual({ traces: [{
      capturedAt: "2026-07-13T18:00:00.000Z",
      state: "committed",
      traceId: "safe-trace-id",
      updatedAt: "2026-07-13T18:00:01.000Z",
    }] });
    const diagnostics = await app.request("http://127.0.0.1/v1/diagnostics/export", {
      headers: authenticated,
      method: "POST",
    });
    const body = await diagnostics.text();
    expect(body).toContain('"contentIncluded":false');
    expect(body).not.toContain("sk-test-raw-canary-never-egress");
  });

  test("sends summaries another Traicer process queued, when it's asked with the secret", async () => {
    let asked = 0;
    const app = createControlApp({
      control: makeCaptureControl(),
      controlToken: token,
      databaseReady: () => true,
      queueCounts: () => ({ committed: 0, pending: 0 }),
      refreshSummaries: () => { asked += 1; },
    });
    const refresh = (headers: Record<string, string>) =>
      app.request("http://127.0.0.1/v1/summaries/refresh", { headers, method: "POST" });
    expect((await refresh({})).status).toBe(401);
    expect(asked).toBe(0);
    expect((await refresh({ authorization: `Bearer ${token}` })).status).toBe(202);
    expect(asked).toBe(1);
  });

  test("requires a reason and invokes trace deletion", async () => {
    const deleted: string[] = [];
    const app = createControlApp({
      control: makeCaptureControl(),
      controlToken: token,
      databaseReady: () => true,
      deleteTrace: async (traceId, reason) => {
        deleted.push(`${traceId}:${reason}`);
        return { id: "manifest-1", status: "deleted" };
      },
    });
    const response = await app.request("http://127.0.0.1/v1/traces/trace-1/delete", {
      body: JSON.stringify({ reason: "Seller requested permanent deletion" }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(deleted).toEqual(["trace-1:Seller requested permanent deletion"]);
  });

  test("streams explicit owner inspection progress and plaintext only over the authenticated loopback API", async () => {
    const trace = {
      schema: "traice.otel-genai.trace/1",
      schemaUrl: "https://opentelemetry.io/schemas/gen-ai-dev/1.42.0-dev",
      semconvCommit: "b694ec35855d8eccfacd5b09e4b72a808b363038",
      span: {
        attributes: {
          "gen_ai.input.messages": [{ parts: [{ content: "owner-visible", type: "text" }], role: "user" }],
          "gen_ai.operation.name": "chat",
          "gen_ai.output.messages": [{ finish_reason: "stop", parts: [{ content: "owner-visible", type: "text" }], role: "assistant" }],
          "gen_ai.provider.name": "openai",
          "gen_ai.request.model": "gpt-test",
          "gen_ai.response.model": "gpt-test",
          "gen_ai.usage.input_tokens": 2,
          "gen_ai.usage.output_tokens": 3,
        },
        kind: "CLIENT",
        name: "chat gpt-test",
      },
      traice: {
        adapter: "openai-responses/1",
        capturedAt: "2026-07-17T08:00:00.000Z",
        client: "codex",
        pipelineVersion: "otel-genai/1",
        provenance: "provider_exchange",
        providerRequest: { input: "owner-visible" },
        providerResponse: { body: { output: "owner-visible" }, statusCode: 200 },
        redaction: { detectorVersion: "builtin/1", profile: "strict-default", replacements: {} },
        traceId: "trace-1",
      },
    } as const;
    const app = createControlApp({
      control: makeCaptureControl(),
      controlToken: token,
      databaseReady: () => true,
      readTrace: async (selector, onProgress) => {
        expect(selector).toBe("trace-1");
        onProgress({ completedBytes: 50, phase: "download", totalBytes: 100 });
        onProgress({ phase: "decrypt" });
        return { source: "storage", trace };
      },
    });
    const response = await app.request("http://127.0.0.1/v1/traces/read", {
      body: JSON.stringify({ selector: "trace-1" }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.text()).trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { completedBytes: 50, phase: "download", totalBytes: 100, type: "progress" },
      { phase: "decrypt", type: "progress" },
      { source: "storage", trace, type: "trace" },
    ]);
  });

  test("accepts shutdown only through the authenticated loopback control path", async () => {
    let shutdowns = 0;
    const app = createControlApp({
      control: makeCaptureControl(),
      controlToken: token,
      databaseReady: () => true,
      onShutdown: () => { shutdowns += 1; },
    });
    expect((await app.request("http://127.0.0.1/v1/control/shutdown", { method: "POST" })).status).toBe(401);
    const response = await app.request("http://127.0.0.1/v1/control/shutdown", {
      headers: { authorization: `Bearer ${token}` },
      method: "POST",
    });
    expect(response.status).toBe(202);
    await Bun.sleep(0);
    expect(shutdowns).toBe(1);
  });
});
