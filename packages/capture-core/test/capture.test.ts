import { describe, expect, test } from "bun:test";

import {
  decryptTraceEnvelope,
  generateDeviceSigningKeyPair,
  sha256Hex,
  verifyBytes,
} from "@traice/crypto";
import type {
  CapturePolicyV1,
  ObservedProviderExchange,
  SignedSafeManifest,
} from "@traice/domain";
import { canonicalBytes } from "@traice/privacy-pipeline";

import { createCaptureEngine } from "../src";

const policy: CapturePolicyV1 = {
  allowedMethods: ["POST"],
  allowedPaths: ["/v1/responses"],
  capturePolicyId: "018f1f0d-91aa-7b64-bb02-7db61861b18c",
  pipelineVersion: "otel-genai/1",
  policyVersion: "policy/1",
  redactionProfile: "strict-default",
  schema: "traice.capture-policy/1",
  successfulResponsesOnly: true,
};

describe("capture engine", () => {
  test("redacts, encrypts, verifies seller storage and signs content-free egress", async () => {
    const keys = await generateDeviceSigningKeyPair();
    const wrappingKey = crypto.getRandomValues(new Uint8Array(32));
    let stored: Uint8Array | undefined;
    let submitted: readonly SignedSafeManifest[] = [];
    const engine = createCaptureEngine(
      {
        bucketAlias: "seller-store-01",
        deviceId: "018f1f0d-91aa-7b64-bb02-7db61861b18d",
        policy,
        signerKeyId: keys.keyId,
        signingPrivateKey: keys.privateKey,
        wrappingKey,
      },
      {
        putEnvelope: async ({ bytes, ciphertextHash }) => {
          stored = bytes.slice();
          expect(await sha256Hex(stored)).toBe(ciphertextHash);
          return {
            encryptedBytes: stored.byteLength,
            integrityAssurance: "full_readback",
            objectCommitment: await sha256Hex(`objects/${ciphertextHash}.trce`),
            storageCapabilityProfileId: "fixture-profile-v1",
          };
        },
      },
      {
        submit: async ({ manifests }) => {
          submitted = manifests;
        },
      }
    );
    const observed: ObservedProviderExchange = {
      adapter: "openai-responses/1",
      captureRunId: "22222222-2222-4222-8222-222222222222",
      capturedAt: "2026-07-13T12:41:20.000Z",
      client: "codex",
      method: "POST",
      model: "sk-qrstuvwxyzABCDEF",
      path: "/v1/responses",
      provider: "openai",
      projectScopeId: "33333333-3333-4333-8333-333333333333",
      requestBody: {
        api_key: "sk-abcdefghijklmnop",
        input: "RAW_CANARY_DO_NOT_EGRESS seller@example.com",
      },
      requestHeaders: { authorization: "Bearer provider-secret" },
      responseBody: { output: [{ content: "synthetic provider response" }] },
      responseStatus: 200,
      traceId: "trace-fixture-1",
      usage: { inputTokens: 3, outputTokens: 4 },
    };

    const outcome = await engine.capture(observed);
    expect(stored).toBeDefined();
    const plaintext = await decryptTraceEnvelope({ envelope: stored!, wrappingKey });
    const decoded = new TextDecoder().decode(plaintext);
    const canonical = JSON.parse(decoded) as Record<string, unknown>;
    expect(decoded).toContain("RAW_CANARY_DO_NOT_EGRESS");
    expect(decoded).not.toContain("seller@example.com");
    expect(decoded).not.toContain("sk-abcdefghijklmnop");
    expect(canonical).toMatchObject({
      schema: "traice.otel-genai.trace/1",
      span: { attributes: { "gen_ai.provider.name": "openai" } },
      traice: { pipelineVersion: "otel-genai/1", provenance: "provider_exchange" },
    });
    expect(submitted).toHaveLength(1);
    const egress = JSON.stringify(submitted);
    expect(egress).not.toContain("RAW_CANARY_DO_NOT_EGRESS");
    expect(egress).not.toContain("provider-secret");
    expect(egress).not.toContain("seller@example.com");
    expect(egress).not.toContain("sk-qrstuvwxyzABCDEF");
    expect(outcome.manifest.manifest).toMatchObject({
      canonicalTraceSchema: "traice.otel-genai.trace/1",
      otelSchemaUrl: "https://opentelemetry.io/schemas/gen-ai-dev/1.42.0-dev",
      pipelineVersion: "otel-genai/1",
      projectScopeId: "33333333-3333-4333-8333-333333333333",
      provenance: "provider_exchange",
      schema: "traice.manifest/3",
    });
    expect(
      await verifyBytes(
        keys.publicKey,
        outcome.manifest.signature,
        canonicalBytes(outcome.manifest.manifest)
      )
    ).toBe(true);
  
    // The marketplace rejects unknown fields and versions. Before changing this
    // list, ship the matching change to traice-market apps/api/src/orpc/lib/manifest.ts.
    expect(submitted[0]?.manifest.schema).toBe("traice.manifest/3");
    expect(Object.keys(submitted[0]?.manifest ?? {}).sort()).toEqual([
      "adapter",
      "bucketAlias",
      "canonicalHash",
      "canonicalTraceSchema",
      "capturePolicyId",
      "capturedAt",
      "ciphertextHash",
      "client",
      "clientManifestId",
      "deviceId",
      "encryptedBytes",
      "inputTokens",
      "model",
      "objectLocatorCommitment",
      "otelSchemaUrl",
      "otelSemconvCommit",
      "outputTokens",
      "pipelineVersion",
      "policyVersion",
      "projectScopeId",
      "provenance",
      "provider",
      "redaction",
      "schema",
      "signerKeyId",
      "storageCapabilityProfileId",
      "storageIntegrityAssurance",
      "storageKind",
      "toolCallCount",
      "verificationTier",
    ]);
  });
});
