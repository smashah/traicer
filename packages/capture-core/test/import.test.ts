import { describe, expect, test } from "bun:test";

import { decryptTraceEnvelope, generateDeviceSigningKeyPair, verifyBytes } from "@traice/crypto";
import type { AgentInstructionsSetting, CapturePolicyV1, ImportedChat, SignedSafeManifest } from "@traice/domain";
import { canonicalBytes } from "@traice/privacy-pipeline";

import { createCaptureEngine, resignPendingManifests } from "../src";

const policy: CapturePolicyV1 = {
  allowedMethods: ["POST"],
  allowedPaths: [],
  capturePolicyId: "strict-default",
  pipelineVersion: "otel-genai/1",
  policyVersion: "1",
  redactionProfile: "strict-default",
  schema: "traice.capture-policy/1",
  successfulResponsesOnly: true,
};
const PROJECT_RULES = "# AGENTS.md\nNever mention the canaryclient account.";
const chat: ImportedChat = {
  endedAt: "2026-11-02T09:05:00.000Z",
  instructions: [PROJECT_RULES],
  messages: [
    { parts: [{ content: "Email sam@northwind-bakery.co.uk about canaryword", type: "text" }], role: "user" },
    { parts: [{ content: "I've written the email.", type: "text" }], role: "assistant" },
  ],
  model: "claude-opus-5-6",
  picturesLeftOut: 0,
  provider: "anthropic",
  source: "claude-code",
  startedAt: "2026-11-02T09:00:00.000Z",
  tokenCountBasis: "reported",
  traceId: "11111111-1111-4111-8111-111111111111",
  usage: { inputTokens: 30, outputTokens: 12 },
};

const save = async (agentInstructions: AgentInstructionsSetting) => {
  const keys = await generateDeviceSigningKeyPair();
  const wrappingKey = crypto.getRandomValues(new Uint8Array(32));
  const stored: Uint8Array[] = [];
  const signed: SignedSafeManifest[] = [];
  const seen: unknown[] = [];
  const engine = createCaptureEngine({
    agentInstructions,
    bucketAlias: "seller-store-01",
    deviceId: "018f1f0d-91aa-7b64-bb02-7db61861b18d",
    policy,
    signerKeyId: keys.keyId,
    signingPrivateKey: keys.privateKey,
    wrappingKey,
  }, {
    putEnvelope: async ({ bytes }) => {
      stored.push(bytes.slice());
      return {
        encryptedBytes: bytes.byteLength,
        integrityAssurance: "full_readback",
        objectCommitment: "d".repeat(64),
        storageCapabilityProfileId: "fixture-profile-v1",
      };
    },
  }, { submit: async ({ manifests }) => { signed.push(...manifests); } }, { observed: (event) => { seen.push(event); } });
  await engine.importChat(chat, { chatKey: "e".repeat(64), removeText: ["canaryword"] });
  const opened = await Promise.all(stored.map(async (envelope) =>
    new TextDecoder().decode(await decryptTraceEnvelope({ envelope, wrappingKey }))));
  // Instruction files are kept apart from the trace, in an object of their own.
  const isHeldBack = (text: string) => text.includes('"traice.agent-instructions/1"') && !text.includes('"span"');
  return {
    heldBack: opened.filter(isHeldBack),
    keys,
    manifest: signed[0]!,
    seen,
    trace: opened.find((text) => !isHeldBack(text))!,
  };
};

describe("importing a chat from a tool's saved history", () => {
  test("is never described as recorded live", async () => {
    const { keys, manifest, trace } = await save("on-request");
    expect(JSON.parse(trace)).toMatchObject({
      schema: "traice.otel-genai.trace/2",
      traice: { provenance: "imported_transcript" },
    });
    expect(manifest.manifest).toMatchObject({
      canonicalTraceSchema: "traice.otel-genai.trace/2",
      client: "claude-code",
      provenance: "imported_transcript",
      schema: "traice.manifest/4",
    });
    expect(await verifyBytes(keys.publicKey, manifest.signature, canonicalBytes(manifest.manifest))).toBe(true);
  });

  test("saves nothing that was removed, and tells Traice nothing that was said", async () => {
    const { manifest, seen, trace } = await save("on-request");
    for (const text of [trace, JSON.stringify(manifest), JSON.stringify(seen)]) {
      expect(text).not.toContain("northwind");
      expect(text).not.toContain("canaryword");
    }
    expect(JSON.stringify([manifest, seen])).not.toContain("written the email");
    expect(JSON.stringify([manifest, seen])).not.toContain("canaryclient");
  });

  test("handles instruction files exactly as a live recording does", async () => {
    const onRequest = await save("on-request");
    expect(onRequest.trace).not.toContain("canaryclient");
    expect(onRequest.heldBack).toHaveLength(1);
    expect(onRequest.heldBack[0]).toContain("canaryclient");
    const never = await save("never");
    expect(never.trace).not.toContain("canaryclient");
    expect(never.heldBack).toEqual([]);
  });

  test("signs waiting summaries again with the names Traice gave out", async () => {
    const { keys, manifest } = await save("on-request");
    let waiting = manifest;
    await resignPendingManifests({
      pendingManifests: () => [waiting],
      replacePendingManifest: (next) => { waiting = next; },
    }, {
      capturePolicyId: "018f1f0d-91aa-7b64-bb02-7db61861b18c",
      deviceId: "7d0f3c1e-52a4-4a8b-9c55-0f8a5f1e2b10",
      policyVersion: "policy/3",
      signingPrivateKey: keys.privateKey,
    });
    expect(waiting.manifest).toMatchObject({
      clientManifestId: manifest.manifest.clientManifestId,
      deviceId: "7d0f3c1e-52a4-4a8b-9c55-0f8a5f1e2b10",
      policyVersion: "policy/3",
      provenance: "imported_transcript",
    });
    expect(await verifyBytes(keys.publicKey, waiting.signature, canonicalBytes(waiting.manifest))).toBe(true);
  });
});
