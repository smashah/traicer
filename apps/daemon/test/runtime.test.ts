import { afterEach, describe, expect, test } from "bun:test";

import type { CaptureBootstrapV2 } from "@traice/api-contract";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  decryptFromX25519Recipient,
  decryptTraceEnvelope,
  generateDeviceSigningKeyPair,
  sha256Hex,
} from "@traice/crypto";
import { openOperationalState } from "@traice/state-sqlite";

import { createCaptureRuntime } from "../src/runtime";

const servers: Bun.Server<undefined>[] = [];
const databasePaths: string[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  for (const path of databasePaths.splice(0)) {
    for (const suffix of ["", "-shm", "-wal"]) {
      Bun.file(`${path}${suffix}`).delete().catch(() => undefined);
    }
  }
});

describe("daemon capture runtime", () => {
  test("captures to encrypted seller storage while marketplace requests remain unavailable", async () => {
    const objects = new Map<string, Uint8Array>();
    const storage = Bun.serve({
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (request.method === "PUT") {
          objects.set(path, new Uint8Array(await request.arrayBuffer()));
          return new Response(null, { headers: { etag: '"fixture"' } });
        }
        const bytes = objects.get(path);
        if (request.method === "HEAD" && bytes) {
          return new Response(null, {
            headers: {
              "content-length": String(bytes.byteLength),
              "x-amz-meta-traice-sha256":
                request.headers.get("x-amz-meta-traice-sha256") ?? path.match(/[a-f0-9]{64}/)?.[0] ?? "",
            },
          });
        }
        if (request.method === "GET" && bytes) {
          return new Response(Uint8Array.from(bytes).buffer);
        }
        if (request.method === "DELETE") {
          objects.delete(path);
          return new Response(null, { status: 204 });
        }
        return new Response("missing", { status: 404 });
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    servers.push(storage);

    const keys = await generateDeviceSigningKeyPair();
    const wrappingKey = crypto.getRandomValues(new Uint8Array(32));
    const databasePath = `/tmp/traicer-runtime-${crypto.randomUUID()}.db`;
    databasePaths.push(databasePath);
    const state = openOperationalState(databasePath);
    const submittedBodies: unknown[] = [];
    const bootstrap: CaptureBootstrapV2 = {
      adapters: [{
        allowedPaths: ["/v1/responses"],
        provider: "openai",
        upstreamOrigin: "https://api.openai.com",
      }],
      bucketAlias: "seller-store-01",
      deviceId: crypto.randomUUID(),
      marketplace: {
        apiBaseUrl: "https://api.traice.market",
        credential: "manifest-capability-secret",
      },
      policy: {
        capturePolicyId: crypto.randomUUID(),
        pipelineVersion: "otel-genai/1",
        policyVersion: "policy/1",
        redactionProfile: "strict-default",
      },
      signerKeyId: keys.keyId,
      signingPrivateKey: keys.privateKey,
      storage: {
        accessKeyId: "fixture-access",
        addressingStyle: "path",
        bucket: "seller-bucket",
        endpoint: `http://127.0.0.1:${storage.port}`,
        prefix: "traice",
        secretAccessKey: "fixture-secret",
        signingRegion: "auto",
        storageCapabilityProfileId: "loopback-s3-v1",
      },
    };
    const runtime = createCaptureRuntime(
      bootstrap,
      bytesToBase64Url(wrappingKey),
      state,
      {
        // A remote classifier must be refused: trace-derived state stays on this machine.
        classifier: { baseUrl: "https://api.typesafe.ai" },
        marketplaceFetch: async (request) => {
          const parsed = await request.clone().json();
          submittedBodies.push(parsed);
          expect(request.headers.get("authorization")).toBe(
            "Bearer manifest-capability-secret"
          );
          return new Response(JSON.stringify({ code: "MARKETPLACE_UNAVAILABLE" }), { status: 503 });
        },
        resolveRoute: async (token) => token === "scoped-route" ? {
          captureRunId: "22222222-2222-4222-8222-222222222222",
          client: "codex",
          expiresAt: "2030-01-01T00:00:00.000Z",
          projectScopeId: "33333333-3333-4333-8333-333333333333",
          providers: ["openai"],
          routeId: "11111111-1111-4111-8111-111111111111",
        } : undefined,
        upstreamFetch: async () =>
          new Response(
            JSON.stringify({
              output: [{ content: "synthetic provider output" }],
              usage: { input_tokens: 3, output_tokens: 4 },
            }),
            { headers: { "content-type": "application/json" } }
          ),
      }
    );
    await runtime.initialize();
    expect(runtime.storageReady()).toBeTrue();

    const response = await runtime.gateway.request(
      "http://127.0.0.1/openai/scoped-route/v1/responses",
      {
        body: JSON.stringify({
          api_key: "sk-abcdefghijklmnop",
          input: "RAW_CANARY_DO_NOT_EGRESS seller@example.com",
          model: "gpt-test",
        }),
        headers: {
          authorization: "Bearer provider-secret",
          "content-type": "application/json",
        },
        method: "POST",
      }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      output: [{ content: "synthetic provider output" }],
    });
    await runtime.scheduler.drain();

    expect(objects.size).toBe(1);
    const encrypted = objects.values().next().value;
    expect(encrypted).toBeDefined();
    if (!encrypted) {
      throw new Error("Expected seller ciphertext");
    }
    const plaintext = new TextDecoder().decode(
      await decryptTraceEnvelope({ envelope: encrypted, wrappingKey })
    );
    expect(plaintext).toContain("RAW_CANARY_DO_NOT_EGRESS");
    expect(plaintext).toContain('"captureRunId":"22222222-2222-4222-8222-222222222222"');
    expect(plaintext).not.toContain("seller@example.com");
    expect(plaintext).not.toContain("sk-abcdefghijklmnop");
    expect(state.counts()).toEqual({ committed: 0, pending: 1 });
    expect(state.traces(10, 0)[0]?.state).toBe("manifest_pending");
    await Bun.sleep(20);
    const labels = state.labelsForTrace(state.traces(10, 0)[0]!.traceId);
    expect(labels.exchange?.kind).toBe("user_request");
    expect(labels.session?.userRequests).toBe(1);
    expect(JSON.stringify(labels)).not.toContain("RAW_CANARY_DO_NOT_EGRESS");
    expect(state.eventsAfter(0).map((event) => event.kind)).toContain("labels.classifier_rejected");
    const egress = JSON.stringify(submittedBodies);
    expect(egress).not.toContain("RAW_CANARY_DO_NOT_EGRESS");
    expect(egress).not.toContain("provider-secret");
    expect(egress).not.toContain("manifest-capability-secret");
    expect(egress).not.toContain("seller@example.com");
    expect(egress).toContain('"projectScopeId":"33333333-3333-4333-8333-333333333333"');
    expect(egress).not.toContain("22222222-2222-4222-8222-222222222222");

    const connectedDeviceId = crypto.randomUUID();
    const connectedPolicyId = crypto.randomUUID();
    let migratedBatch: { manifests?: { manifest?: Record<string, unknown>; signature?: string }[] } | undefined;
    const connectedRuntime = createCaptureRuntime(
      {
        ...bootstrap,
        deviceId: connectedDeviceId,
        policy: {
          ...bootstrap.policy,
          capturePolicyId: connectedPolicyId,
          policyVersion: "policy/2",
        },
      },
      bytesToBase64Url(wrappingKey),
      state,
      {
        marketplaceFetch: async (request) => {
          migratedBatch = await request.json() as typeof migratedBatch;
          return new Response(JSON.stringify({ success: true }), { status: 202 });
        },
      }
    );
    expect(await connectedRuntime.reconcile()).toBe(1);
    expect(migratedBatch?.manifests?.[0]?.manifest).toMatchObject({
      capturePolicyId: connectedPolicyId,
      deviceId: connectedDeviceId,
      policyVersion: "policy/2",
    });
    expect(migratedBatch?.manifests?.[0]?.signature).toBeString();
    expect(state.counts()).toEqual({ committed: 1, pending: 0 });
    expect(connectedRuntime.marketplaceStatus()).toBe("connected");
    storage.stop(true);
    const failOpen = await runtime.gateway.request(
      "http://127.0.0.1/openai/scoped-route/v1/responses",
      {
        body: JSON.stringify({ input: "storage health check", model: "gpt-test" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }
    );
    expect(failOpen.status).toBe(200);
    await runtime.scheduler.drain();
    expect(runtime.storageReady()).toBeFalse();
    state.close();
  });
});

describe("agent instructions", () => {
  const secretNote = "Jane leads infrastructure at Acme";
  const setup = async (agentInstructions?: "never" | "on-request") => {
    const objects = new Map<string, Uint8Array>();
    const storage = Bun.serve({
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (request.method === "PUT") {
          objects.set(path, new Uint8Array(await request.arrayBuffer()));
          return new Response(null, { headers: { etag: '"fixture"' } });
        }
        if (request.method === "DELETE") {
          objects.delete(path);
          return new Response(null, { status: 204 });
        }
        const bytes = objects.get(path);
        if (!bytes) {
          return new Response(
            "<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>",
            { headers: { "content-type": "application/xml" }, status: 404 }
          );
        }
        return request.method === "HEAD"
          ? new Response(null, {
              headers: {
                "content-length": String(bytes.byteLength),
                "x-amz-meta-traice-sha256": path.match(/[a-f0-9]{64}/)?.[0] ?? "",
              },
            })
          : new Response(Uint8Array.from(bytes).buffer);
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    servers.push(storage);
    const keys = await generateDeviceSigningKeyPair();
    const databasePath = `/tmp/traicer-runtime-${crypto.randomUUID()}.db`;
    databasePaths.push(databasePath);
    const state = openOperationalState(databasePath);
    const recipient = await crypto.subtle.generateKey("X25519", true, ["deriveBits"]);
    if (!("privateKey" in recipient)) throw new Error("Expected an X25519 key pair");
    const work: { value: Record<string, unknown>[] } = { value: [] };
    const envelopes: string[] = [];
    const sent: { readonly body: Record<string, unknown>; readonly path: string }[] = [];
    const runtime = createCaptureRuntime(
      {
        ...(agentInstructions ? { agentInstructions } : {}),
        adapters: [{ allowedPaths: ["/v1/responses"], provider: "openai", upstreamOrigin: "https://api.openai.com" }],
        bucketAlias: "seller-store-01",
        deviceId: crypto.randomUUID(),
        legacyAdapterCapability: "local-capability-000",
        legacyClient: "codex",
        marketplace: { apiBaseUrl: "https://api.traice.market", credential: "capability" },
        policy: {
          capturePolicyId: crypto.randomUUID(),
          pipelineVersion: "otel-genai/1",
          policyVersion: "1",
          redactionProfile: "strict-default",
        },
        signerKeyId: keys.keyId,
        signingPrivateKey: keys.privateKey,
        storage: {
          accessKeyId: "fixture-access",
          addressingStyle: "path",
          bucket: "seller-bucket",
          endpoint: `http://127.0.0.1:${storage.port}`,
          prefix: "traice",
          secretAccessKey: "fixture-secret",
          signingRegion: "auto",
          storageCapabilityProfileId: "loopback-s3-v1",
        },
      },
      bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      state,
      {
        marketplaceFetch: async (request) => {
          if (request.url.endsWith("/v1/traicer/work")) return Response.json({ data: work.value });
          const body = await request.json() as { envelopeCiphertext?: string };
          sent.push({ body, path: new URL(request.url).pathname });
          if (body.envelopeCiphertext) envelopes.push(body.envelopeCiphertext);
          return Response.json({ data: { id: "fixture", status: "ok" }, success: true });
        },
        upstreamFetch: async () => Response.json({ output: [], status: "completed" }),
      }
    );
    await runtime.initialize();
    await runtime.scheduler.drain();
    await runtime.gateway.request("http://127.0.0.1/openai/local-capability-000/v1/responses", {
      body: JSON.stringify({
        input: [
          { content: [{ text: `# AGENTS.md instructions\n${secretNote}`, type: "input_text" }], role: "user", type: "message" },
          { content: [{ text: "Fix the login bug", type: "input_text" }], role: "user", type: "message" },
        ],
        model: "gpt-test",
      }),
      method: "POST",
    });
    await runtime.scheduler.drain();
    const { canonicalHash } = state.committedManifests()[0]!.manifest;
    const deliverWith = async (terms: Record<string, unknown>) => {
      work.value = [{
        agreement: { terms },
        buyerKey: {
          algorithm: "X25519",
          fingerprint: "buyer",
          publicKey: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", recipient.publicKey))),
        },
        dataset: { datasetRoot: "root", id: "dataset", orderedManifestCommitments: [canonicalHash] },
        quote: { id: "quote", licenceVersion: "1" },
        request: { id: "request", intendedUse: "Evaluate coding agents", rightsTerms: terms },
      }];
      await runtime.prepareDelivery("request");
      const capability = JSON.parse(new TextDecoder().decode(
        await decryptFromX25519Recipient(recipient.privateKey, envelopes.at(-1)!)
      )) as {
        agentInstructions?: { canonicalHash: string; traceCanonicalHash: string; url: string }[];
        objects: { canonicalHash: string; url: string }[];
        wrappingKey: string;
      };
      const open = async (url: string) => decryptTraceEnvelope({
        envelope: new Uint8Array(await (await fetch(url)).arrayBuffer()),
        wrappingKey: base64UrlToBytes(capability.wrappingKey),
      });
      return { capability, open };
    };
    return { canonicalHash, deliverWith, objects, runtime, sent, state, work };
  };

  test("keeps imported chats apart, and only offers them to a buyer who said yes", async () => {
    const { canonicalHash, runtime, sent, state, work } = await setup();
    const live = state.committedManifests()[0]!;
    // The app saves chats in its own process, then tells the recorder there is something new.
    state.queueManifest(crypto.randomUUID(), {
      ...live,
      manifest: {
        ...live.manifest,
        canonicalHash: "e".repeat(64),
        canonicalTraceSchema: "traice.otel-genai.trace/2",
        ciphertextHash: "f".repeat(64),
        clientManifestId: crypto.randomUUID(),
        provenance: "imported_transcript",
        schema: "traice.manifest/4",
        tokenCountBasis: "reported",
      },
    } as Parameters<typeof state.queueManifest>[1]);
    sent.length = 0;
    runtime.refreshSummaries();
    await runtime.scheduler.drain();
    expect(state.counts()).toEqual({ committed: 2, pending: 0 });
    const inventory = sent.find(({ body }) => Array.isArray(body.segments))?.body as {
      segments: { filterDimensions: Record<string, unknown>; label: string }[];
    };
    expect(inventory.segments.map(({ filterDimensions }) => filterDimensions.provenance).sort()).toEqual([
      ["imported_transcript"], ["provider_exchange"],
    ]);

    const chosen = async (rightsTerms: Record<string, unknown>): Promise<unknown> => {
      work.value = [{ request: { id: "request", requestedTraceCount: 10, rightsTerms } }];
      sent.length = 0;
      await runtime.commitDataset("request");
      return sent.find(({ body }) => Array.isArray(body.orderedManifestCommitments))?.body.orderedManifestCommitments;
    };
    for (const terms of [{}, { importedChats: "excluded" }, { importedChats: true }]) {
      expect(await chosen(terms)).toEqual([canonicalHash]);
    }
    expect(await chosen({ importedChats: "included" })).toEqual([canonicalHash, "e".repeat(64)].sort());
    state.close();
  });

  test("delivers a recording without them unless the signed terms include them", async () => {
    const { canonicalHash, deliverWith, runtime, state } = await setup();

    const plain = await deliverWith({ agentInstructions: "excluded" });
    expect(plain.capability.agentInstructions).toBeUndefined();
    const text = new TextDecoder().decode(await plain.open(plain.capability.objects[0]!.url));
    expect(text).toContain("Fix the login bug");
    expect(text).not.toContain(secretNote);
    expect((await deliverWith({})).capability.agentInstructions).toBeUndefined();

    const asked = await deliverWith({ agentInstructions: "included" });
    const [instructions] = asked.capability.agentInstructions!;
    expect(instructions?.traceCanonicalHash).toBe(canonicalHash);
    const opened = await asked.open(instructions!.url);
    expect(new TextDecoder().decode(opened)).toContain(secretNote);
    // The trace the buyer already verified names this exact text.
    expect(text).toContain(`"canonicalHash":"${await sha256Hex(opened)}"`);
    await runtime.scheduler.drain();
    state.close();
  });

  test("deletes them together with their recording", async () => {
    const { objects, runtime, state } = await setup();
    expect(objects.size).toBe(2);
    await runtime.deleteTrace(state.traces(10, 0)[0]!.traceId, "seller requested deletion");
    expect(objects.size).toBe(0);
    state.close();
  });

  test("never keeps them when the seller says so, and refuses an agreement that needs them", async () => {
    const { deliverWith, objects, runtime, state } = await setup("never");
    expect(objects.size).toBe(1);
    const { capability, open } = await deliverWith({ agentInstructions: "included" });
    expect(capability.agentInstructions).toEqual([]);
    const text = new TextDecoder().decode(await open(capability.objects[0]!.url));
    expect(text).toContain('"withheld":{"agentInstructions":{"count":1}}');
    expect(text).not.toContain(secretNote);
    await expect(runtime.proposeAgreement("request")).rejects.toThrow("never keep them");
    state.close();
  });
});
