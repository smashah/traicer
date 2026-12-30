import type { CaptureBootstrapV1, CaptureBootstrapV2 } from "@traice/api-contract";
import { resolve } from "node:path";
import { createCaptureEngine } from "@traice/capture-core";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  decryptTraceEnvelope,
  encryptForX25519Recipient,
  encryptTraceEnvelope,
  sha256Hex,
  signBytes,
} from "@traice/crypto";
import type {
  AgentInstructionsSetting,
  CanonicalTrace,
  CapturePolicyV1,
  SignedSafeManifest,
  WithheldAgentInstructions,
} from "@traice/domain";
import {
  createMarketplaceClient,
  createMarketplaceManifestClient,
  type MarketplaceFetch,
} from "@traice/marketplace-client";
import { canonicalBytes, canonicalJson, redactExchange } from "@traice/privacy-pipeline";
import {
  ClassifierEndpointError,
  createSessionLabeler,
  createSystemOneClient,
  inventoryDimensions,
  type SystemOneClient,
  type SystemOneFetch,
} from "@traice/session-labels";
import type { openOperationalState } from "@traice/state-sqlite";
import { createS3CompatibleObjectStore } from "@traice/storage-s3";
import {
  createPlaintextTraceCache,
  createTraceReader,
  TraceReadError,
  type TraceReadProgress,
} from "@traice/trace-reader";
import { Hono } from "hono";

import {
  createGatewayScheduler,
  createAnthropicGateway,
  createOpenAiGateway,
  type GatewayFetch,
} from "./gateway";
import { createCallTally } from "./call-tally";
import type { CaptureRoute } from "./capture-routes";

type OperationalState = ReturnType<typeof openOperationalState>;

const decoder = new TextDecoder();

const isMissingObject = (error: unknown): boolean =>
  error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound");

const withheldInstructions = (canonical: Uint8Array): WithheldAgentInstructions | undefined =>
  (JSON.parse(decoder.decode(canonical)) as CanonicalTrace).traice.withheld?.agentInstructions;

// The buyer ticks this on the request, and both sides sign it as an agreement term.
const includesAgentInstructions = (terms: unknown): boolean =>
  terms !== null && typeof terms === "object" &&
  Reflect.get(terms, "agentInstructions") === "included";

// Imported chats could have been edited, so a buyer only gets them after agreeing to.
const includesImportedChats = (terms: unknown): boolean =>
  terms !== null && typeof terms === "object" &&
  Reflect.get(terms, "importedChats") === "included";

export interface ClassifierSettings {
  readonly apiKey?: string;
  readonly baseUrl: string;
  readonly fetch?: SystemOneFetch;
  readonly model?: string;
}

export interface RuntimeOverrides {
  readonly cacheDirectory?: string;
  readonly chatGptCodexBase?: string;
  readonly classifier?: ClassifierSettings;
  readonly cacheMaxBytes?: number;
  readonly marketplaceFetch?: MarketplaceFetch;
  readonly resolveRoute?: (routeToken: string) => Promise<CaptureRoute | undefined>;
  readonly upstreamFetch?: GatewayFetch;
}

export const createCaptureRuntime = (
  bootstrap: CaptureBootstrapV1 | CaptureBootstrapV2,
  vaultKey: string,
  state: OperationalState,
  overrides: RuntimeOverrides = {}
) => {
  const adapters = "adapters" in bootstrap
    ? bootstrap.adapters
    : [{
        allowedPaths: bootstrap.policy.allowedPaths,
        provider: new URL(bootstrap.upstreamOrigin).hostname.includes("anthropic")
          ? "anthropic" as const
          : "openai" as const,
        upstreamOrigin: bootstrap.upstreamOrigin,
      }];
  const agentInstructions: AgentInstructionsSetting =
    ("agentInstructions" in bootstrap ? bootstrap.agentInstructions : undefined) ?? "on-request";
  const legacyAdapterCapability = "adapterCapability" in bootstrap
    ? bootstrap.adapterCapability
    : bootstrap.legacyAdapterCapability;
  const legacyClient = "client" in bootstrap ? bootstrap.client : bootstrap.legacyClient;
  const marketplaceConfig = {
    apiBaseUrl: bootstrap.marketplace.apiBaseUrl,
    ...(bootstrap.marketplace.credential
      ? { credential: bootstrap.marketplace.credential }
      : {}),
    ...(overrides.marketplaceFetch ? { fetch: overrides.marketplaceFetch } : {}),
  };
  const remoteSink = createMarketplaceManifestClient(marketplaceConfig);
  const marketplace = createMarketplaceClient(marketplaceConfig);
  const durableSink = state.createDurableManifestSink(remoteSink);
  const storageCredentials = {
    accessKeyId: bootstrap.storage.accessKeyId,
    secretAccessKey: bootstrap.storage.secretAccessKey,
    ...(bootstrap.storage.sessionToken
      ? { sessionToken: bootstrap.storage.sessionToken }
      : {}),
  };
  const objectStore = createS3CompatibleObjectStore(
    {
      addressingStyle: bootstrap.storage.addressingStyle,
      bucket: bootstrap.storage.bucket,
      endpoint: bootstrap.storage.endpoint,
      prefix: bootstrap.storage.prefix,
      signingRegion: bootstrap.storage.signingRegion,
      storageCapabilityProfileId: bootstrap.storage.storageCapabilityProfileId,
    },
    storageCredentials,
    state.multipartJournal
  );
  const plaintextCache = createPlaintextTraceCache({
    directory: overrides.cacheDirectory ?? resolve(process.cwd(), "cache", "decrypted"),
    ...(overrides.cacheMaxBytes === undefined ? {} : { maxBytes: overrides.cacheMaxBytes }),
  });
  const traceReader = createTraceReader({
    cache: plaintextCache,
    getEnvelope: objectStore.getEnvelope,
    resolveTrace: async (selector) => state.ownerTrace(selector, bootstrap.storage.prefix),
    wrappingKey: base64UrlToBytes(vaultKey),
  });
  let storageReady = false;
  let marketplaceState: "connected" | "disconnected" | "unavailable" = bootstrap.marketplace.credential
    ? "unavailable"
    : "disconnected";
  // Session labels: deterministic rules always run; a classifier is used only
  // when the seller points Traicer at a /v1/systemone server on this machine.
  let classifier: SystemOneClient | undefined;
  if (overrides.classifier) {
    try {
      classifier = createSystemOneClient({
        ...(overrides.classifier.apiKey ? { apiKey: overrides.classifier.apiKey } : {}),
        baseUrl: overrides.classifier.baseUrl,
        ...(overrides.classifier.fetch ? { fetch: overrides.classifier.fetch } : {}),
      });
    } catch (error) {
      if (!(error instanceof ClassifierEndpointError)) throw error;
      state.recordEvent("labels.classifier_rejected", { safeErrorCode: "classifier_not_loopback" });
    }
  }
  let lastClassifierError = 0;
  const labeler = createSessionLabeler({
    ...(classifier ? { classifier } : {}),
    ...(overrides.classifier?.model ? { model: overrides.classifier.model } : {}),
    onClassifierError: () => {
      if (Date.now() - lastClassifierError < 60_000) return;
      lastClassifierError = Date.now();
      state.recordEvent("labels.classifier_unavailable", { safeErrorCode: "classifier_unavailable" });
    },
    onError: () => state.recordEvent("labels.failed", { safeErrorCode: "labelling_failed" }),
    restore: state.savedSessionLabels,
    sink: { exchange: state.recordTraceLabels, session: state.recordSessionLabels },
  });
  const redactedTraces = new Map<string, CanonicalTrace>();
  const queuedManifests = new Set<string>();
  let labelsChanged = false;
  let lastInventoryPublish = 0;
  const policy: CapturePolicyV1 = {
    allowedMethods: ["POST"],
    allowedPaths: [...new Set(adapters.flatMap((adapter) => adapter.allowedPaths))],
    capturePolicyId: bootstrap.policy.capturePolicyId,
    pipelineVersion: bootstrap.policy.pipelineVersion,
    policyVersion: bootstrap.policy.policyVersion,
    redactionProfile: bootstrap.policy.redactionProfile,
    schema: "traice.capture-policy/1",
    successfulResponsesOnly: true,
  };
  const engine = createCaptureEngine(
    {
      agentInstructions,
      bucketAlias: bootstrap.bucketAlias,
      deviceId: bootstrap.deviceId,
      policy,
      signerKeyId: bootstrap.signerKeyId,
      signingPrivateKey: bootstrap.signingPrivateKey,
      wrappingKey: base64UrlToBytes(vaultKey),
    },
    objectStore,
    durableSink,
    {
      committed: ({ traceId }) => state.recordCommitted(traceId),
      encrypted: ({ canonicalHash, ciphertextHash, traceId }) => {
        storageReady = true;
        state.recordEncrypted(traceId, canonicalHash, ciphertextHash);
        const trace = redactedTraces.get(traceId);
        redactedTraces.delete(traceId);
        if (trace) {
          labelsChanged = true;
          void labeler.ingest(trace, traceId);
        }
      },
      failed: ({ code, stage, traceId }) => {
        redactedTraces.delete(traceId);
        if (stage === "manifest") {
          state.recordEvent("manifest.delivery_deferred", {
            safeErrorCode: "marketplace_unavailable",
          });
          return;
        }
        if (stage === "storage") storageReady = false;
        state.recordFailure(traceId, stage, code);
      },
      manifestPending: ({ clientManifestId, traceId }) => {
        queuedManifests.add(traceId);
        state.recordManifestPending(traceId, clientManifestId);
      },
      observed: ({ capturedAt, traceId, ...context }) => state.recordObserved(traceId, capturedAt, context),
      redacted: ({ trace, traceId }) => {
        redactedTraces.set(traceId, trace);
      },
    }
  );
  const scheduler = createGatewayScheduler();
  const calls = createCallTally();
  let captureEnabled = false;
  const gateway = new Hono();
  const gatewayDependencies = (upstreamOrigin: string) => ({
    ...(legacyAdapterCapability ? { adapterCapability: legacyAdapterCapability } : {}),
    capture: async (exchange: Parameters<typeof engine.capture>[0]) => {
      try {
        await engine.capture(exchange);
      } catch (error) {
        // Once the trace is stored, a marketplace error only delays the manifest.
        if (!queuedManifests.has(exchange.traceId)) throw error;
      } finally {
        queuedManifests.delete(exchange.traceId);
      }
    },
    ...(overrides.chatGptCodexBase ? { chatGptCodexBase: overrides.chatGptCodexBase } : {}),
    captureEnabled: () => captureEnabled,
    ...(legacyClient ? { client: legacyClient } : {}),
    ...(overrides.upstreamFetch ? { fetchUpstream: overrides.upstreamFetch } : {}),
    onOutcome: calls.record,
    ...(overrides.resolveRoute ? { resolveRoute: overrides.resolveRoute } : {}),
    scheduler,
    upstreamOrigin,
  });
  for (const adapter of adapters) {
    gateway.route("/", adapter.provider === "anthropic"
      ? createAnthropicGateway(gatewayDependencies(adapter.upstreamOrigin))
      : createOpenAiGateway(gatewayDependencies(adapter.upstreamOrigin)));
  }

  const publishInventory = async () => {
    const manifests = state.committedManifests();
    const captured = manifests.map(({ manifest }) => new Date(manifest.capturedAt).getTime());
    const now = new Date().toISOString();
    const sourceStartAt = captured.length > 0
      ? new Date(Math.min(...captured)).toISOString()
      : now;
    const sourceEndAt = captured.length > 0
      ? new Date(Math.max(...captured)).toISOString()
      : now;
    const eligible = manifests.length;
    const traceBand = (count: number) => count < 10 ? "under-10" : count < 100 ? "10-99" : count < 1_000 ? "100-999" : "1000+";
    const tokenBand = (count: number) => count < 10_000 ? "under-10k" : count < 1_000_000 ? "10k-999k" : "1m+";
    // Live recordings and imported chats are never counted together: a buyer has to
    // see which is which before asking for them.
    const groups = new Map<string, { readonly isImported: boolean; readonly projectScopeId: string; readonly scoped: typeof manifests[number][] }>();
    for (const signed of manifests) {
      const isImported = signed.manifest.provenance === "imported_transcript";
      const projectScopeId = signed.manifest.projectScopeId ?? "unscoped";
      const key = `${isImported}:${projectScopeId}`;
      const group = groups.get(key) ?? { isImported, projectScopeId, scoped: [] };
      group.scoped.push(signed);
      groups.set(key, group);
    }
    const sessionRows = state.sessionInventory();
    const labelDimensions = (projectScopeId: string) =>
      inventoryDimensions(sessionRows.filter((row) => (row.projectScopeId ?? "unscoped") === projectScopeId));
    lastInventoryPublish = Date.now();
    labelsChanged = false;
    const snapshotPayload = {
      aggregateDimensions: {
        providers: [...new Set(manifests.map(({ manifest }) => manifest.provider))],
        verificationTier: "self_attested",
      },
      counts: {
        deleted: 0,
        eligible,
        listed: eligible >= 10 ? eligible : 0,
        private: eligible < 10 ? eligible : 0,
        quarantined: 0,
        uploadFailed: 0,
      },
      deviceId: bootstrap.deviceId,
      generatedAt: now,
      segments: [...groups.values()].map(({ isImported, projectScopeId, scoped }) => {
        // Labels are worked out while recording, so an imported chat has none.
        const { domain = [], task = [], ...labelled } = isImported ? {} : labelDimensions(projectScopeId);
        return {
        coarseningLevel: 1,
        effectiveFrom: sourceStartAt,
        eligibleManifestCount: scoped.length,
        filterDimensions: {
          adapter: [...new Set(scoped.map(({ manifest }) => manifest.adapter))],
          ...(agentInstructions === "on-request" ? { agentInstructions: ["on-request"] } : {}),
          ...labelled,
          domain: ["software-development", ...domain],
          model: [...new Set(scoped.map(({ manifest }) => manifest.model))],
          projectScopeId,
          provenance: [isImported ? "imported_transcript" : "provider_exchange"],
          provider: [...new Set(scoped.map(({ manifest }) => manifest.provider))],
          task: ["coding-agent", ...task],
          verificationTier: ["self_attested"],
        },
        label: isImported ? "Chats imported from a tool's saved history" : "Seller-approved coding-agent traces",
        tokenCountBand: tokenBand(scoped.reduce((total, item) => total + item.manifest.inputTokens + item.manifest.outputTokens, 0)),
        traceCountBand: traceBand(scoped.length),
        visibility: scoped.length >= 10 ? "qualified_buyers" as const : "private" as const,
        };
      }),
      sourceEndAt,
      sourceStartAt,
    };
    return marketplace.commitInventorySnapshot({
      ...snapshotPayload,
      signature: await signBytes(bootstrap.signingPrivateKey, canonicalBytes(snapshotPayload)),
    });
  };

  const commitDataset = async (requestId: string) => {
    const work = (await marketplace.workQueue()).data.find((item) => item.request.id === requestId);
    if (!work) throw new Error("Marketplace request is not available to this seller");
    if (work.dataset) return work.dataset;
    const requestedScope = typeof work.request.projectScopeId === "string"
      ? work.request.projectScopeId
      : undefined;
    const matching = state.committedManifests().filter((signed) => requestedScope === undefined || (
      signed.manifest.projectScopeId === requestedScope
    ));
    const recordedLive = matching.filter(({ manifest }) => manifest.provenance === "provider_exchange");
    const manifests = (includesImportedChats(work.request.rightsTerms)
      ? [...recordedLive, ...matching.filter(({ manifest }) => manifest.provenance !== "provider_exchange")]
      : recordedLive
    ).slice(0, work.request.requestedTraceCount);
    if (manifests.length === 0) {
      throw new Error(matching.length > 0
        ? "This buyer only wants chats recorded live, and you have none ready"
        : "No committed local manifests are eligible");
    }
    const orderedManifestCommitments = manifests
      .map(({ manifest }) => manifest.canonicalHash)
      .sort();
    const datasetRoot = await sha256Hex(canonicalJson(orderedManifestCommitments));
    const totals = manifests.reduce(
      (total, { manifest }) => ({
        encryptedBytes: total.encryptedBytes + manifest.encryptedBytes,
        inputTokens: total.inputTokens + manifest.inputTokens,
        outputTokens: total.outputTokens + manifest.outputTokens,
        traceCount: total.traceCount + 1,
      }),
      { encryptedBytes: 0, inputTokens: 0, outputTokens: 0, traceCount: 0 }
    );
    const payload = {
      datasetRoot,
      deviceId: bootstrap.deviceId,
      orderedManifestCommitments,
      requestId,
      safeTotals: totals,
      signatureAlgorithm: "Ed25519" as const,
    };
    return (await marketplace.commitDataset({
      ...payload,
      signature: await signBytes(bootstrap.signingPrivateKey, canonicalBytes(payload)),
    })).data;
  };

  const proposeAgreement = async (requestId: string) => {
    const work = (await marketplace.workQueue()).data.find((item) => item.request.id === requestId);
    if (!work?.dataset || !work.quote) throw new Error("A committed dataset and active quote are required");
    const purpose = work.request.intendedUse;
    const terms = work.request.rightsTerms;
    if (typeof purpose !== "string" || !terms || typeof terms !== "object" || Array.isArray(terms)) {
      throw new Error("Marketplace agreement terms are invalid");
    }
    if (includesAgentInstructions(terms) && agentInstructions === "never") {
      throw new Error("This buyer wants your agent instructions, but Traicer is set to never keep them");
    }
    const signed = {
      datasetManifestId: work.dataset.id,
      licenceVersion: work.quote.licenceVersion,
      purpose,
      quoteId: work.quote.id,
      requestId,
      sellerDeviceId: bootstrap.deviceId,
      terms: terms as Readonly<Record<string, unknown>>,
    };
    return (await marketplace.proposeAgreement({
      datasetManifestId: signed.datasetManifestId,
      deviceId: bootstrap.deviceId,
      licenceVersion: signed.licenceVersion,
      purpose: signed.purpose,
      quoteId: signed.quoteId,
      requestId,
      sellerAcceptanceSignature: await signBytes(
        bootstrap.signingPrivateKey,
        canonicalBytes(signed)
      ),
      terms: signed.terms,
    })).data;
  };

  const prepareDelivery = async (requestId: string) => {
    const work = (await marketplace.workQueue()).data.find((item) => item.request.id === requestId);
    if (!work?.dataset || !work.agreement || !work.buyerKey) {
      throw new Error("An accepted agreement, dataset, and active buyer key are required");
    }
    if (work.buyerKey.algorithm !== "X25519") throw new Error("The active buyer key is not X25519");
    const allManifests = state.committedManifests();
    const byCanonicalHash = new Map(allManifests.map((signed) => [signed.manifest.canonicalHash, signed]));
    const selected = work.dataset.orderedManifestCommitments.map((commitment) => byCanonicalHash.get(commitment));
    if (selected.some((manifest) => !manifest)) throw new Error("The committed dataset is no longer available locally");
    const deliveryWrappingKey = crypto.getRandomValues(new Uint8Array(32));
    const localWrappingKey = base64UrlToBytes(vaultKey);
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    const objects: { canonicalHash: string; ciphertextHash: string; url: string }[] = [];
    const instructionObjects: {
      canonicalHash: string;
      ciphertextHash: string;
      traceCanonicalHash: string;
      url: string;
    }[] = [];
    const deliver = async (canonical: Uint8Array, traceId: string) => {
      const envelope = await encryptTraceEnvelope({
        canonicalBytes: canonical,
        traceId,
        wrappingKey: deliveryWrappingKey,
      });
      await objectStore.putEnvelope({ bytes: envelope.bytes, ciphertextHash: envelope.ciphertextHash });
      state.recordDeliveryObject(envelope.ciphertextHash, expiresAt);
      return {
        canonicalHash: envelope.canonicalHash,
        ciphertextHash: envelope.ciphertextHash,
        url: await objectStore.presignGet(envelope.ciphertextHash, 900),
      };
    };
    const sendInstructions = includesAgentInstructions(work.agreement.terms);
    try {
      for (const signed of selected) {
        if (!signed) continue;
        const original = await objectStore.getEnvelope(signed.manifest.ciphertextHash);
        const canonical = await decryptTraceEnvelope({ envelope: original, wrappingKey: localWrappingKey });
        const object = await deliver(canonical, signed.manifest.clientManifestId);
        objects.push(object);
        const instructionsHash = sendInstructions
          ? withheldInstructions(canonical)?.ciphertextHash
          : undefined;
        if (instructionsHash) {
          const instructions = await decryptTraceEnvelope({
            envelope: await objectStore.getEnvelope(instructionsHash),
            wrappingKey: localWrappingKey,
          });
          instructionObjects.push({
            ...await deliver(instructions, signed.manifest.clientManifestId),
            traceCanonicalHash: object.canonicalHash,
          });
        }
      }
      const capability = {
        ...(sendInstructions ? { agentInstructions: instructionObjects } : {}),
        datasetRoot: work.dataset.datasetRoot,
        expiresAt,
        objects,
        schema: "traice.delivery-capability/1",
        wrappingKey: bytesToBase64Url(deliveryWrappingKey),
      };
      const payload = {
        buyerKeyFingerprint: work.buyerKey.fingerprint,
        datasetManifestId: work.dataset.id,
        deviceId: bootstrap.deviceId,
        envelopeAlgorithm: "X25519-HKDF-SHA256-AES-256-GCM/v1",
        envelopeCiphertext: await encryptForX25519Recipient(
          work.buyerKey.publicKey,
          canonicalBytes(capability)
        ),
        expiresAt,
      };
      return (await marketplace.submitDeliveryEnvelope({
        ...payload,
        sellerSignature: await signBytes(bootstrap.signingPrivateKey, canonicalBytes(payload)),
      })).data;
    } finally {
      deliveryWrappingKey.fill(0);
      localWrappingKey.fill(0);
    }
  };

  const cleanupExpiredDeliveries = async (): Promise<number> => {
    let deleted = 0;
    for (const object of state.expiredDeliveryObjects()) {
      try {
        await objectStore.deleteEnvelope(object.ciphertextHash);
        state.markDeliveryObjectDeleted(object.ciphertextHash);
        deleted += 1;
      } catch {
        state.recordEvent("delivery.cleanup_failed", { safeErrorCode: "storage_unavailable" });
      }
    }
    return deleted;
  };

  const deleteTrace = async (traceId: string, reason: string) => {
    const trace = state.traceObject(traceId);
    if (!trace) throw new Error("Committed local trace not found");
    // Only the trace says where its instructions are, so read it before deleting it.
    // On a retry it may already be gone, along with its instructions.
    const canonical = await objectStore.getEnvelope(trace.ciphertextHash)
      .then((envelope) => decryptTraceEnvelope({ envelope, wrappingKey: base64UrlToBytes(vaultKey) }))
      .catch((error: unknown) => {
        if (isMissingObject(error)) return undefined;
        throw error;
      });
    const instructionsHash = canonical ? withheldInstructions(canonical)?.ciphertextHash : undefined;
    if (instructionsHash) await objectStore.deleteEnvelope(instructionsHash);
    await objectStore.deleteEnvelope(trace.ciphertextHash);
    const signedPayload = {
      clientManifestId: trace.clientManifestId,
      deviceId: bootstrap.deviceId,
      reason,
      tombstonedAt: new Date().toISOString(),
    };
    const response = await marketplace.tombstoneManifest({
      ...signedPayload,
      signature: await signBytes(bootstrap.signingPrivateKey, canonicalBytes(signedPayload)),
    });
    state.tombstoneTrace(traceId, trace.clientManifestId, "seller_requested");
    return response.data;
  };

  // Close idle sessions, then republish inventory at most hourly when labels changed.
  const maintainLabels = async (): Promise<void> => {
    if (await labeler.closeIdle() > 0) labelsChanged = true;
    if (!labelsChanged || !captureEnabled || Date.now() - lastInventoryPublish < 3_600_000) return;
    await publishInventory().catch(() => {
      state.recordEvent("marketplace.inventory_deferred", { safeErrorCode: "marketplace_unavailable" });
    });
  };

  return {
    abortMultipart: objectStore.abortMultipart,
    calls: calls.total,
    gateway,
    // Captures finish after the client has its reply, so let them settle first.
    finishRun: async (captureRunId: string) => {
      await Promise.race([scheduler.drain(), new Promise((settle) => setTimeout(settle, 10_000))]);
      return calls.takeRun(captureRunId);
    },
    deleteTrace,
    labelsForTrace: state.labelsForTrace,
    maintainLabels,
    initialize: async () => {
      await plaintextCache.purge();
      const checkedAt = new Date().toISOString();
      let storageProbe: Awaited<ReturnType<typeof objectStore.probe>>;
      try {
        storageProbe = await objectStore.probe();
      } catch {
        storageProbe = {
          checks: {
            capabilityCreate: false,
            capabilityExpire: false,
            delete: false,
            head: false,
            readIntegrity: false,
            write: false,
          },
          versioningEnabled: undefined,
        };
      }
      const storagePassed = Object.values(storageProbe.checks).every(Boolean);
      storageReady = storagePassed;
      const storagePayload = {
        bucketAlias: bootstrap.bucketAlias,
        checkedAt,
        checks: storageProbe.checks,
        deviceId: bootstrap.deviceId,
        encryptionMode: "AES-256-GCM per trace with a wrapped data key",
        ...(!storagePassed ? { safeErrorCode: "STORAGE_CONFORMANCE_FAILED" } : {}),
        signatureAlgorithm: "Ed25519" as const,
        status: storagePassed ? "passed" as const : "failed" as const,
        storageKind: "s3_compatible",
        ...(storageProbe.versioningEnabled === undefined
          ? {}
          : { versioningEnabled: storageProbe.versioningEnabled }),
      };
      if (!storagePassed) throw new Error("Seller storage conformance failed");

      const dryRunAdapter = adapters[0]!;
      const provider = dryRunAdapter.provider;
      const fixtureSecret = "trc_fixture_secret_that_must_not_survive";
      const fixture = redactExchange({
        adapter: provider === "anthropic" ? "anthropic-messages/1" : "openai-responses/1",
        capturedAt: checkedAt,
        client: legacyClient ?? "traicer-dry-run",
        method: "POST",
        model: "traicer-dry-run",
        path: dryRunAdapter.allowedPaths[0] ?? "/",
        provider,
        requestBody: { authorization: fixtureSecret, prompt: "safe fixture" },
        requestHeaders: { authorization: `Bearer ${fixtureSecret}` },
        responseBody: { output: "safe fixture response" },
        responseStatus: 200,
        traceId: crypto.randomUUID(),
        usage: { inputTokens: 2, outputTokens: 3 },
      }, policy);
      const canonical = canonicalJson(fixture.trace);
      const dryResults = {
        canonicalisation: canonical.length > 0,
        parser: true,
        policyAllowlist: policy.allowedPaths.length > 0,
        redaction: !canonical.includes(fixtureSecret),
        storageConformance: storagePassed,
      };
      const dryPassed = Object.values(dryResults).every(Boolean);
      const dryPayload = {
        adapter: provider === "anthropic" ? "anthropic-messages/1" : "openai-responses/1",
        capturePolicyId: bootstrap.policy.capturePolicyId,
        deviceId: bootstrap.deviceId,
        fixtureVersion: "builtin-safety/1",
        ...(!dryPassed ? { quarantineReason: "A built-in safety fixture failed" } : {}),
        results: dryResults,
        runAt: checkedAt,
        signatureAlgorithm: "Ed25519" as const,
        status: dryPassed ? "passed" as const : "quarantined" as const,
      };
      if (!dryPassed) throw new Error("Capture safety dry run failed");

      const storageHealth = {
        ...storagePayload,
        signature: await signBytes(bootstrap.signingPrivateKey, canonicalBytes(storagePayload)),
      };
      const dryRun = {
        ...dryPayload,
        signature: await signBytes(bootstrap.signingPrivateKey, canonicalBytes(dryPayload)),
      };
      captureEnabled = true;
      scheduler.schedule(Promise.allSettled([
        marketplace.commitStorageHealth(storageHealth),
        marketplace.commitDryRun(dryRun),
      ]).then((results) => {
        if (results.some((result) => result.status === "rejected")) {
          state.recordEvent("marketplace.bootstrap_pending", {
            safeErrorCode: "marketplace_unavailable",
          });
        }
      }));
    },
    commitDataset,
    cleanupExpiredDeliveries,
    publishInventory: async () => {
      if (bootstrap.marketplace.credential) await publishInventory();
    },
    refreshSummaries: () => {
      if (!bootstrap.marketplace.credential) return;
      scheduler.schedule(
        state.reconcile(remoteSink)
          .then(publishInventory)
          .then(() => {
            marketplaceState = "connected";
          })
          .catch(() => {
            state.recordEvent("marketplace.inventory_deferred", { safeErrorCode: "marketplace_unavailable" });
          })
      );
    },
    clearTraceCache: plaintextCache.clear,
    pauseCapture: () => {
      captureEnabled = false;
    },
    prepareDelivery,
    proposeAgreement,
    purgeTraceCache: plaintextCache.purge,
    readTrace: async (
      selector: string,
      onProgress: (event: TraceReadProgress) => void
    ) => {
      try {
        const result = await traceReader.read(selector, { onProgress });
        if (result.source === "storage") storageReady = true;
        return { source: result.source, trace: result.trace };
      } catch (error) {
        if (error instanceof TraceReadError && error.code === "storage_unavailable") storageReady = false;
        throw error;
      }
    },
    marketplaceStatus: () => marketplaceState,
    reconcile: async () => {
      if (!bootstrap.marketplace.credential) return 0;
      try {
        for (const signed of state.pendingManifests()) {
          if (
            signed.manifest.deviceId === bootstrap.deviceId
            && signed.manifest.capturePolicyId === bootstrap.policy.capturePolicyId
            && signed.manifest.policyVersion === bootstrap.policy.policyVersion
          ) continue;
          const manifest = {
            ...signed.manifest,
            capturePolicyId: bootstrap.policy.capturePolicyId,
            deviceId: bootstrap.deviceId,
            policyVersion: bootstrap.policy.policyVersion,
          } as SignedSafeManifest["manifest"];
          state.replacePendingManifest({
            manifest,
            signature: await signBytes(bootstrap.signingPrivateKey, canonicalBytes(manifest)),
          });
        }
        const pending = state.pendingManifests().length;
        const committed = await state.reconcile(remoteSink);
        if (pending === 0) await marketplace.workQueue();
        marketplaceState = "connected";
        return committed;
      } catch (error) {
        marketplaceState = "unavailable";
        throw error;
      }
    },
    resumeCapture: () => {
      captureEnabled = true;
    },
    workQueue: async () => (await marketplace.workQueue()).data,
    scheduler,
    storageReady: () => storageReady,
    traceCacheStats: plaintextCache.stats,
  };
};
