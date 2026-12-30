import {
  bytesToBase64Url,
  encryptTraceEnvelope,
  sha256Hex,
  signBytes,
} from "@traice/crypto";
import {
  AGENT_INSTRUCTIONS_SCHEMA,
  type AgentInstructionsSetting,
  type CanonicalTrace,
  MANIFEST_SCHEMA,
  OTEL_GENAI_SEMCONV_COMMIT,
  OTEL_GENAI_PIPELINE_VERSION,
  OTEL_GENAI_SCHEMA_URL,
  IMPORTED_MANIFEST_SCHEMA,
  type CaptureOutcome,
  type CapturePolicyV1,
  type ImportedChat,
  type ObservedProviderExchange,
  type SafeManifest,
  type SafeUploadReceipt,
  type SignedSafeManifest,
  type TraceProvider,
  type WithheldAgentInstructions,
} from "@traice/domain";
import {
  canonicalBytes,
  canonicalJson,
  redactExchange,
  type RedactChatOptions,
  redactImportedChat,
  stripTransportSecrets,
} from "@traice/privacy-pipeline";

export const sanitizeTransportHeaders = stripTransportSecrets;

export interface SellerObjectStore {
  readonly putEnvelope: (input: {
    readonly bytes: Uint8Array;
    readonly ciphertextHash: string;
  }) => Promise<SafeUploadReceipt>;
}

export interface MarketplaceManifestSink {
  readonly submit: (input: {
    readonly idempotencyKey: string;
    readonly manifests: readonly SignedSafeManifest[];
  }) => Promise<void>;
}

export interface CaptureEngineConfig {
  readonly agentInstructions?: AgentInstructionsSetting;
  readonly bucketAlias: string;
  readonly deviceId: string;
  readonly policy: CapturePolicyV1;
  readonly signerKeyId: string;
  readonly signingPrivateKey: string;
  readonly wrappingKey: Uint8Array;
}

export interface CaptureEngineHooks {
  readonly committed?: (input: {
    readonly clientManifestId: string;
    readonly traceId: string;
  }) => void;
  readonly encrypted?: (input: {
    readonly canonicalHash: string;
    readonly ciphertextHash: string;
    readonly traceId: string;
  }) => void;
  readonly failed?: (input: {
    readonly code: "capture_failed";
    readonly stage: "privacy" | "encryption" | "storage" | "manifest";
    readonly traceId: string;
  }) => void;
  readonly manifestPending?: (input: {
    readonly clientManifestId: string;
    readonly traceId: string;
  }) => void;
  // Receives the redacted canonical trace in-process (for local labelling).
  // Implementations must not log, persist or transmit the trace itself.
  readonly redacted?: (input: {
    readonly trace: CanonicalTrace;
    readonly traceId: string;
  }) => void;
  readonly observed?: (input: {
    readonly captureRunId?: string;
    readonly capturedAt: string;
    readonly chatKey?: string;
    readonly client: string;
    readonly projectScopeId?: string;
    readonly provenance: CanonicalTrace["traice"]["provenance"];
    readonly provider: TraceProvider;
    readonly traceId: string;
  }) => void;
}

const coarseHour = (value: string): string => {
  const date = new Date(value);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
};

const countToolCalls = (value: unknown): number => {
  if (Array.isArray(value)) return value.reduce((total, item) => total + countToolCalls(item), 0);
  if (!value || typeof value !== "object") return 0;
  const record = value as Readonly<Record<string, unknown>>;
  return (record.type === "tool_call" ? 1 : 0)
    + Object.values(record).reduce<number>((total, item) => total + countToolCalls(item), 0);
};

type Stage = "privacy" | "encryption" | "storage" | "manifest";

export const createCaptureEngine = (
  config: CaptureEngineConfig,
  objectStore: SellerObjectStore,
  manifestSink: MarketplaceManifestSink,
  hooks: CaptureEngineHooks = {}
) => {
  /** Encrypts and stores a trace that is already redacted, then signs its safe summary. */
  const commit = async (
    redacted: CanonicalTrace,
    agentInstructions: readonly string[],
    enter: (stage: Stage) => void
  ): Promise<CaptureOutcome> => {
    const { traceId } = redacted.traice;
    const { attributes } = redacted.span;
    const withheld: WithheldAgentInstructions = { count: agentInstructions.length };
    const kept = withheld.count > 0 && config.agentInstructions !== "never";
    enter("encryption");
    const instructions = kept
      ? await encryptTraceEnvelope({
          canonicalBytes: canonicalBytes({
            // Without the salt, a buyer could test the hash in the trace against
            // public instruction files to work out which project this is.
            salt: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32))),
            schema: AGENT_INSTRUCTIONS_SCHEMA,
            texts: agentInstructions,
          }),
          traceId,
          wrappingKey: config.wrappingKey,
        })
      : undefined;
    const trace: CanonicalTrace = withheld.count === 0 ? redacted : {
      ...redacted,
      traice: {
        ...redacted.traice,
        withheld: {
          agentInstructions: instructions
            ? {
                canonicalHash: instructions.canonicalHash,
                ciphertextHash: instructions.ciphertextHash,
                count: withheld.count,
              }
            : withheld,
        },
      },
    };
    hooks.redacted?.({ trace, traceId });
    const encrypted = await encryptTraceEnvelope({
      canonicalBytes: canonicalBytes(trace),
      traceId,
      wrappingKey: config.wrappingKey,
    });
    enter("storage");
    if (instructions) {
      await objectStore.putEnvelope({
        bytes: instructions.bytes,
        ciphertextHash: instructions.ciphertextHash,
      });
    }
    const receipt = await objectStore.putEnvelope({
      bytes: encrypted.bytes,
      ciphertextHash: encrypted.ciphertextHash,
    });
    if (receipt.encryptedBytes !== encrypted.bytes.byteLength) {
      throw new Error("Seller storage byte count did not reconcile");
    }
    hooks.encrypted?.({
      canonicalHash: encrypted.canonicalHash,
      ciphertextHash: encrypted.ciphertextHash,
      traceId,
    });

    const { provenance, redaction, transcript } = trace.traice;
    const isImported = provenance === "imported_transcript";
    const manifest = {
      adapter: trace.traice.adapter,
      bucketAlias: config.bucketAlias,
      canonicalHash: encrypted.canonicalHash,
      canonicalTraceSchema: trace.schema,
      capturePolicyId: config.policy.capturePolicyId,
      capturedAt: coarseHour(trace.traice.capturedAt),
      ciphertextHash: encrypted.ciphertextHash,
      client: trace.traice.client,
      clientManifestId: crypto.randomUUID(),
      deviceId: config.deviceId,
      encryptedBytes: encrypted.bytes.byteLength,
      inputTokens: attributes["gen_ai.usage.input_tokens"],
      model: attributes["gen_ai.request.model"],
      objectLocatorCommitment: receipt.objectCommitment,
      outputTokens: attributes["gen_ai.usage.output_tokens"],
      otelSchemaUrl: OTEL_GENAI_SCHEMA_URL,
      otelSemconvCommit: OTEL_GENAI_SEMCONV_COMMIT,
      pipelineVersion: OTEL_GENAI_PIPELINE_VERSION,
      policyVersion: config.policy.policyVersion,
      provider: attributes["gen_ai.provider.name"],
      provenance,
      redaction: {
        detectorVersion: redaction.detectorVersion,
        profile: redaction.profile,
        replacementCounts: redaction.replacements,
      },
      ...(trace.traice.projectScopeId === undefined
        ? {}
        : { projectScopeId: trace.traice.projectScopeId }),
      schema: isImported ? IMPORTED_MANIFEST_SCHEMA : MANIFEST_SCHEMA,
      signerKeyId: config.signerKeyId,
      storageCapabilityProfileId: receipt.storageCapabilityProfileId,
      storageIntegrityAssurance: receipt.integrityAssurance,
      storageKind: "s3_compatible",
      ...(transcript ? { tokenCountBasis: transcript.tokenCountBasis } : {}),
      // Each live request replays the whole conversation, so count only its new
      // calls. An imported chat holds the conversation once.
      toolCallCount: countToolCalls(
        attributes[isImported ? "gen_ai.input.messages" : "gen_ai.output.messages"] ?? []
      ),
      verificationTier: "self_attested",
    } satisfies SafeManifest;
    const signedManifest = {
      manifest,
      signature: await signBytes(config.signingPrivateKey, canonicalBytes(manifest)),
    } satisfies SignedSafeManifest;
    hooks.manifestPending?.({ clientManifestId: manifest.clientManifestId, traceId });
    enter("manifest");
    await manifestSink.submit({
      idempotencyKey: `manifest:${manifest.clientManifestId}`,
      manifests: [signedManifest],
    });
    hooks.committed?.({ clientManifestId: manifest.clientManifestId, traceId });
    return {
      canonicalHash: encrypted.canonicalHash,
      ciphertextHash: encrypted.ciphertextHash,
      manifest: signedManifest,
      traceId,
    };
  };

  const reportingFailure = async (
    traceId: string,
    work: (enter: (stage: Stage) => void) => Promise<CaptureOutcome>
  ): Promise<CaptureOutcome> => {
    let stage: Stage = "privacy";
    try {
      return await work((next) => {
        stage = next;
      });
    } catch (error) {
      hooks.failed?.({ code: "capture_failed", stage, traceId });
      throw error;
    }
  };

  return {
    capture: (observed: ObservedProviderExchange): Promise<CaptureOutcome> =>
      reportingFailure(observed.traceId, async (enter) => {
        const { agentInstructions, trace } = redactExchange(observed, config.policy);
        hooks.observed?.({
          ...(observed.captureRunId ? { captureRunId: observed.captureRunId } : {}),
          capturedAt: observed.capturedAt,
          ...(observed.chatKey ? { chatKey: observed.chatKey } : {}),
          client: observed.client,
          ...(observed.projectScopeId ? { projectScopeId: observed.projectScopeId } : {}),
          provenance: "provider_exchange",
          provider: observed.provider,
          traceId: observed.traceId,
        });
        return commit(trace, agentInstructions, enter);
      }),
    /** Saves a chat a tool had already written to disk. It is never labelled as recorded live. */
    importChat: (
      chat: ImportedChat,
      options: RedactChatOptions & { readonly chatKey: string }
    ): Promise<CaptureOutcome> =>
      reportingFailure(chat.traceId, async (enter) => {
        const { agentInstructions, trace } = await redactImportedChat(chat, config.policy, options);
        hooks.observed?.({
          capturedAt: chat.endedAt,
          chatKey: options.chatKey,
          client: chat.source,
          provenance: "imported_transcript",
          provider: chat.provider,
          traceId: chat.traceId,
        });
        return commit(trace, agentInstructions, enter);
      }),
    fingerprintConfig: async (): Promise<string> =>
      sha256Hex(
        canonicalJson({
          bucketAlias: config.bucketAlias,
          deviceId: config.deviceId,
          policy: config.policy,
          signerKeyId: config.signerKeyId,
        })
      ),
  };
};

/**
 * Summaries saved before an account was connected carry this computer's own
 * placeholder names. Traice only takes them signed with the names it gave out.
 */
export const resignPendingManifests = async (
  store: {
    readonly pendingManifests: () => readonly SignedSafeManifest[];
    readonly replacePendingManifest: (signed: SignedSafeManifest) => void;
  },
  account: {
    readonly capturePolicyId: string;
    readonly deviceId: string;
    readonly policyVersion: string;
    readonly signingPrivateKey: string;
  }
): Promise<void> => {
  const { signingPrivateKey, ...names } = account;
  for (const signed of store.pendingManifests()) {
    if (
      signed.manifest.deviceId === names.deviceId
      && signed.manifest.capturePolicyId === names.capturePolicyId
      && signed.manifest.policyVersion === names.policyVersion
    ) continue;
    const manifest = { ...signed.manifest, ...names } satisfies SafeManifest;
    store.replacePendingManifest({
      manifest,
      signature: await signBytes(signingPrivateKey, canonicalBytes(manifest)),
    });
  }
};
