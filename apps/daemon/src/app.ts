import { Schema } from "effect";
import { Hono } from "hono";
import { Effect } from "effect";
import { stream, streamSSE } from "hono/streaming";

import { PauseRequestV1 } from "@traice/api-contract";
import { constantTimeEqual } from "@traice/crypto";
import { DETECTOR_VERSION, type CanonicalTrace } from "@traice/domain";
import type { CaptureControlShape } from "@traice/effect-runtime";
import type { ExchangeLabels, SessionLabels } from "@traice/session-labels";
import type { TraceReadProgress } from "@traice/trace-reader";

import type { CallSummary } from "./call-tally";
import type { CaptureRouteInput } from "./capture-routes";

export interface ControlDependencies {
  readonly abortMultipart?: (ciphertextHash: string) => Promise<boolean>;
  readonly calls?: () => CallSummary;
  readonly control: CaptureControlShape;
  readonly controlToken: string;
  readonly databaseReady: () => boolean;
  readonly commitDataset?: (requestId: string) => Promise<unknown>;
  readonly clearTraceCache?: () => Promise<{ readonly removed: number }>;
  readonly gatewayReady?: () => boolean;
  readonly labelsForTrace?: (traceId: string) => {
    readonly exchange?: ExchangeLabels;
    readonly session?: SessionLabels;
  };
  readonly issueCaptureRoute?: (input: CaptureRouteInput) => Promise<{
    readonly expiresAt: string;
    readonly routeId: string;
    readonly routeToken: string;
  }>;
  readonly instanceId?: string;
  readonly marketplaceStatus?: () => "connected" | "disconnected" | "unavailable";
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onShutdown?: () => void;
  readonly proposeAgreement?: (requestId: string) => Promise<unknown>;
  readonly prepareDelivery?: (requestId: string) => Promise<unknown>;
  readonly protocolVersion?: 1 | 2;
  /** Sends summaries another Traicer process has queued, then updates the totals on Traice. */
  readonly refreshSummaries?: () => void;
  readonly revokeCaptureRoute?: (routeId: string) => Promise<{
    readonly calls?: CallSummary;
    readonly revoked: boolean;
  }>;
  readonly queueCounts?: () => { readonly committed: number; readonly pending: number };
  readonly storageReady?: () => boolean;
  readonly readTrace?: (
    selector: string,
    onProgress: (event: TraceReadProgress) => void
  ) => Promise<{ readonly source: "cache" | "storage"; readonly trace: CanonicalTrace }>;
  readonly eventsAfter?: (sequence: number) => readonly {
    readonly createdAt: string;
    readonly details: Readonly<Record<string, boolean | number | string>>;
    readonly kind: string;
    readonly sequence: number;
  }[];
  readonly deleteTrace?: (traceId: string, reason: string) => Promise<unknown>;
  readonly traces?: (limit: number, offset: number) => readonly {
    readonly capturedAt: string;
    readonly state: string;
    readonly traceId: string;
    readonly updatedAt: string;
  }[];
  readonly workQueue?: () => Promise<readonly unknown[]>;
  readonly traceCacheStats?: () => Promise<{ readonly bytes: number; readonly entries: number }>;
}

export const createControlApp = (dependencies: ControlDependencies) => {
  const app = new Hono();

  app.use("/v1/*", async (context, next) => {
    const host = new URL(context.req.url).hostname;
    const bearer = context.req.header("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!(host === "127.0.0.1" || host === "localhost" || host === "[::1]")) {
      return context.json({ code: "LOOPBACK_REQUIRED", message: "Loopback access is required" }, 403);
    }
    if (!constantTimeEqual(bearer, dependencies.controlToken)) {
      return context.json({ code: "UNAUTHENTICATED", message: "Control capability required" }, 401);
    }
    return next();
  });

  app.get("/v1/health", async (context) => {
    const captureStatus = await Effect.runPromise(dependencies.control.status());
    const calls = dependencies.calls?.();
    return context.json({
      ...(calls ? { calls } : {}),
      // The last call decides: a listener that is up but not recording is not healthy.
      captureStatus: captureStatus === "healthy" && calls?.lastProblem ? "degraded" : captureStatus,
      database: dependencies.databaseReady() ? "ready" : "error",
      gateway: dependencies.gatewayReady?.()
        ? captureStatus === "paused"
          ? "paused"
          : "ready"
        : "not_started",
      manifests: dependencies.queueCounts?.() ?? { committed: 0, pending: 0 },
      marketplace: dependencies.marketplaceStatus?.() ?? "disconnected",
      storage: dependencies.storageReady?.() ? "ready" : "unavailable",
      instanceId: dependencies.instanceId,
      protocolVersion: dependencies.protocolVersion ?? 1,
      spool: captureStatus === "paused" ? "paused" : "ready",
    });
  });

  app.get("/v1/status", async (context) => {
    const captureStatus = await Effect.runPromise(dependencies.control.status());
    return context.json({
      adaptersEnabled: dependencies.gatewayReady?.() ? 1 : 0,
      captureStatus,
      committedManifestCount: dependencies.queueCounts?.().committed ?? 0,
      protocolVersion: dependencies.protocolVersion ?? 1,
      queuedTraceCount: dependencies.queueCounts?.().pending ?? 0,
    });
  });

  app.get("/v1/adapters", (context) =>
    context.json({
      adapters: dependencies.gatewayReady?.()
        ? [{ compatibility: "declared", id: "active-provider", state: "enabled", visibility: "gateway" }]
        : [],
    })
  );

  app.post("/v1/capture-routes", async (context) => {
    if (!dependencies.issueCaptureRoute) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    try {
      const route = await dependencies.issueCaptureRoute(await context.req.json<CaptureRouteInput>());
      return context.json({ data: route, success: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid capture route";
      return context.json({ code: "INVALID_REQUEST", message }, 400);
    }
  });

  app.delete("/v1/capture-routes/:id", async (context) => {
    if (!dependencies.revokeCaptureRoute) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    const routeId = context.req.param("id");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(routeId)) {
      return context.json({ code: "INVALID_REQUEST", message: "A route UUID is required" }, 400);
    }
    return context.json({ ...await dependencies.revokeCaptureRoute(routeId), success: true });
  });

  app.get("/v1/storage/status", (context) =>
    context.json({
      databaseReady: dependencies.databaseReady(),
      manifestQueue: dependencies.queueCounts?.() ?? { committed: 0, pending: 0 },
      spool: "encrypted_only",
    })
  );

  app.post("/v1/storage/multipart/:hash/abort", async (context) => {
    if (!dependencies.abortMultipart) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    const ciphertextHash = context.req.param("hash");
    if (!/^[a-f0-9]{64}$/.test(ciphertextHash)) {
      return context.json({ code: "INVALID_REQUEST", message: "A lowercase SHA-256 hash is required" }, 400);
    }
    return context.json({ aborted: await dependencies.abortMultipart(ciphertextHash), success: true });
  });

  app.get("/v1/traces", (context) => {
    const limit = Number.parseInt(context.req.query("limit") ?? "50", 10);
    const offset = Number.parseInt(context.req.query("offset") ?? "0", 10);
    return context.json({ traces: dependencies.traces?.(limit, offset) ?? [] });
  });

  app.get("/v1/traces/:id/labels", (context) => {
    const traceId = context.req.param("id");
    if (traceId.length < 1 || traceId.length > 128) {
      return context.json({ code: "INVALID_REQUEST", message: "A trace ID is required" }, 400);
    }
    return context.json({ labels: dependencies.labelsForTrace?.(traceId) ?? {} });
  });

  app.post("/v1/traces/read", async (context) => {
    if (!dependencies.readTrace) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Trace reading is not configured" }, 409);
    }
    const input: { selector?: unknown } = await context.req
      .json<{ selector?: unknown }>()
      .catch(() => ({}));
    if (typeof input.selector !== "string" || input.selector.length < 1 || input.selector.length > 1_024) {
      return context.json({ code: "INVALID_REQUEST", message: "A trace ID or configured object key is required" }, 400);
    }
    const selector = input.selector;
    context.header("cache-control", "no-store");
    context.header("content-type", "application/x-ndjson; charset=utf-8");
    return stream(context, async (output) => {
      let writes = Promise.resolve();
      const write = (value: unknown) => {
        writes = writes.then(async () => {
          await output.write(`${JSON.stringify(value)}\n`);
        });
      };
      try {
        const result = await dependencies.readTrace!(selector, (event) => {
          write({ ...event, type: "progress" });
        });
        await writes;
        await output.write(`${JSON.stringify({ ...result, type: "trace" })}\n`);
      } catch {
        await writes;
        await output.write(`${JSON.stringify({
          code: "TRACE_READ_FAILED",
          message: "The selected trace could not be read safely",
          type: "error",
        })}\n`);
      }
    });
  });

  app.get("/v1/cache/plaintext", async (context) =>
    context.json({
      cache: await dependencies.traceCacheStats?.() ?? { bytes: 0, entries: 0 },
      maxAgeDays: 7,
    })
  );

  app.delete("/v1/cache/plaintext", async (context) => {
    const cleared = await dependencies.clearTraceCache?.() ?? { removed: 0 };
    return context.json({ cleared, success: true });
  });

  app.post("/v1/traces/:id/delete", async (context) => {
    if (!dependencies.deleteTrace) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    const traceId = context.req.param("id");
    const input = await context.req.json<{ reason?: unknown }>();
    if (typeof input.reason !== "string" || input.reason.trim().length < 8 || input.reason.length > 500) {
      return context.json({ code: "INVALID_REQUEST", message: "A deletion reason is required" }, 400);
    }
    try {
      return context.json({ data: await dependencies.deleteTrace(traceId, input.reason.trim()), success: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Trace deletion failed";
      return context.json({ code: "TRACE_DELETE_FAILED", message }, 409);
    }
  });

  app.get("/v1/redaction/profiles", (context) =>
    context.json({
      detectorVersion: DETECTOR_VERSION,
      profiles: [{ id: "strict-default", state: "active" }],
    })
  );

  app.post("/v1/summaries/refresh", (context) => {
    if (!dependencies.refreshSummaries) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    dependencies.refreshSummaries();
    return context.json({ accepted: true, success: true }, 202);
  });

  app.get("/v1/work", async (context) =>
    context.json({ items: await dependencies.workQueue?.() ?? [] })
  );

  app.post("/v1/datasets/commit", async (context) => {
    if (!dependencies.commitDataset) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    const input = await context.req.json<{ requestId?: unknown }>();
    if (typeof input.requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(input.requestId)) {
      return context.json({ code: "INVALID_REQUEST", message: "A request UUID is required" }, 400);
    }
    return context.json({ data: await dependencies.commitDataset(input.requestId), success: true });
  });

  app.post("/v1/agreements/propose", async (context) => {
    if (!dependencies.proposeAgreement) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    const input = await context.req.json<{ requestId?: unknown }>();
    if (typeof input.requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(input.requestId)) {
      return context.json({ code: "INVALID_REQUEST", message: "A request UUID is required" }, 400);
    }
    return context.json({ data: await dependencies.proposeAgreement(input.requestId), success: true });
  });

  app.post("/v1/deliveries/prepare", async (context) => {
    if (!dependencies.prepareDelivery) {
      return context.json({ code: "CAPTURE_NOT_CONFIGURED", message: "Capture is not configured" }, 409);
    }
    const input = await context.req.json<{ requestId?: unknown }>();
    if (typeof input.requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(input.requestId)) {
      return context.json({ code: "INVALID_REQUEST", message: "A request UUID is required" }, 400);
    }
    return context.json({ data: await dependencies.prepareDelivery(input.requestId), success: true });
  });

  app.get("/v1/events", (context) => {
    const after = Number.parseInt(context.req.header("last-event-id") ?? "0", 10);
    return streamSSE(context, async (stream) => {
      let sequence = Number.isFinite(after) ? after : 0;
      const deadline = Date.now() + 25_000;
      while (!stream.aborted && Date.now() < deadline) {
        const events = dependencies.eventsAfter?.(sequence) ?? [];
        for (const event of events) {
          sequence = event.sequence;
          await stream.writeSSE({
            data: JSON.stringify({ createdAt: event.createdAt, details: event.details }),
            event: event.kind,
            id: String(event.sequence),
          });
        }
        await stream.sleep(events.length > 0 ? 250 : 1_000);
      }
    });
  });

  app.post("/v1/diagnostics/export", async (context) => {
    const captureStatus = await Effect.runPromise(dependencies.control.status());
    return context.json({
      generatedAt: new Date().toISOString(),
      privacy: { contentIncluded: false, credentialsIncluded: false, pathsIncluded: false },
      schema: "traice.diagnostics/1",
      status: {
        captureStatus,
        databaseReady: dependencies.databaseReady(),
        gatewayReady: dependencies.gatewayReady?.() ?? false,
        manifests: dependencies.queueCounts?.() ?? { committed: 0, pending: 0 },
      },
      versions: {
        canonicalTrace: "traice.otel-genai.trace/1",
        database: 1,
        detector: DETECTOR_VERSION,
        envelope: 1,
        protocol: dependencies.protocolVersion ?? 1,
      },
    });
  });

  app.post("/v1/control/pause", async (context) => {
    const input = Schema.decodeUnknownSync(PauseRequestV1)(await context.req.json());
    const captureStatus = await Effect.runPromise(dependencies.control.pause(input.reason));
    dependencies.onPause?.();
    return context.json({ captureStatus, success: true });
  });

  app.post("/v1/control/resume", async (context) => {
    const captureStatus = await Effect.runPromise(dependencies.control.resume());
    dependencies.onResume?.();
    return context.json({ captureStatus, success: true });
  });

  app.post("/v1/control/shutdown", (context) => {
    if (!dependencies.onShutdown) {
      return context.json({ code: "SHUTDOWN_NOT_CONFIGURED", message: "Shutdown is not configured" }, 409);
    }
    queueMicrotask(() => dependencies.onShutdown?.());
    return context.json({ accepted: true, success: true }, 202);
  });

  return app;
};
