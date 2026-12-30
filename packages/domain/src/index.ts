import { Schema } from "effect";

export const CANONICAL_TRACE_SCHEMA = "traice.otel-genai.trace/1" as const;
// An imported chat was never a provider exchange, so it has its own schema and
// can't be mistaken for one that Traicer recorded live.
export const IMPORTED_TRACE_SCHEMA = "traice.otel-genai.trace/2" as const;
export const MANIFEST_SCHEMA = "traice.manifest/3" as const;
export const IMPORTED_MANIFEST_SCHEMA = "traice.manifest/4" as const;
export const OTEL_GENAI_SEMCONV_COMMIT = "b694ec35855d8eccfacd5b09e4b72a808b363038" as const;
export const OTEL_GENAI_SCHEMA_URL = "https://opentelemetry.io/schemas/gen-ai-dev/1.42.0-dev" as const;
export const OTEL_GENAI_PIPELINE_VERSION = "otel-genai/1" as const;

// builtin/1 traces stay readable; new captures are written with DETECTOR_VERSION.
export const DETECTOR_VERSIONS = ["builtin/1", "builtin/2"] as const;
export type DetectorVersion = (typeof DETECTOR_VERSIONS)[number];
export const DETECTOR_VERSION = "builtin/2" as const satisfies DetectorVersion;

// What happens to the user's own instruction files, memories and skill lists.
// They are always cut out of the trace. "on-request" keeps them beside it, for a
// buyer whose signed agreement includes them; "never" discards them.
export const AGENT_INSTRUCTIONS_SETTINGS = ["on-request", "never"] as const;
export type AgentInstructionsSetting = (typeof AGENT_INSTRUCTIONS_SETTINGS)[number];
export const AGENT_INSTRUCTIONS_SCHEMA = "traice.agent-instructions/1" as const;

export interface WithheldAgentInstructions {
  // Set only when the text was kept: the hashes of its canonical and encrypted forms.
  readonly canonicalHash?: string;
  readonly ciphertextHash?: string;
  readonly count: number;
}

export type CaptureStatus = "healthy" | "paused" | "degraded" | "error";

export type CaptureProvider = "anthropic" | "openai";

// Imported chats can come from tools that use any model company.
export type TraceProvider = CaptureProvider | "other";

/**
 * Where a trace came from. `provider_exchange` was recorded live by Traicer.
 * `imported_transcript` was read from a file a tool had saved, which its owner
 * could have edited. Never show the second as recorded live.
 */
export const TRACE_PROVENANCES = ["provider_exchange", "imported_transcript"] as const;
export type TraceProvenance = (typeof TRACE_PROVENANCES)[number];

export const HISTORY_SOURCES = ["claude-code", "codex", "opencode", "chatgpt", "claude"] as const;
export type HistorySource = (typeof HISTORY_SOURCES)[number];

/** `reported` came from the tool's own records; `estimated` is worked out from the text length. */
export type TokenCountBasis = "estimated" | "reported";

export type TraceState =
  | { readonly state: "observed"; readonly traceId: string }
  | { readonly state: "parsed"; readonly traceId: string }
  | {
      readonly state: "redacted";
      readonly traceId: string;
      readonly redactionProfile: string;
    }
  | {
      readonly state: "canonicalised";
      readonly traceId: string;
      readonly canonicalHash: string;
    }
  | {
      readonly state: "encrypted";
      readonly traceId: string;
      readonly canonicalHash: string;
      readonly ciphertextHash: string;
    }
  | {
      readonly state: "quarantined";
      readonly traceId: string;
      readonly reason: "parse_error" | "policy_rejected" | "secret_remaining";
    }
  | {
      readonly state: "dropped";
      readonly traceId: string;
      readonly reason: "queue_full" | "unsupported";
    };

export interface SafeStatus {
  readonly adaptersEnabled: number;
  readonly captureStatus: CaptureStatus;
  readonly committedManifestCount: number;
  readonly protocolVersion: 1;
  readonly queuedTraceCount: number;
}

export interface CapturePolicyV1 {
  readonly schema: "traice.capture-policy/1";
  readonly capturePolicyId: string;
  readonly policyVersion: string;
  readonly pipelineVersion: typeof OTEL_GENAI_PIPELINE_VERSION;
  readonly redactionProfile: string;
  readonly allowedMethods: readonly ["POST"];
  readonly allowedPaths: readonly string[];
  readonly successfulResponsesOnly: boolean;
}

export interface ObservedProviderExchange {
  readonly adapter: string;
  readonly captureRunId?: string;
  readonly capturedAt: string;
  /** A one-way code for the tool's own session, so the same chat isn't imported later. Never stored in the trace. */
  readonly chatKey?: string;
  readonly client: string;
  readonly method: "POST";
  readonly model: string;
  readonly path: string;
  readonly provider: CaptureProvider;
  readonly projectScopeId?: string;
  readonly requestBody: unknown;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly responseBody: unknown;
  readonly responseStatus: number;
  readonly traceId: string;
  readonly usage: {
    readonly cacheCreationInputTokens?: number;
    readonly cacheReadInputTokens?: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly reasoningOutputTokens?: number;
  };
}

export interface RedactionReport {
  readonly detectorVersion: DetectorVersion;
  readonly profile: string;
  readonly replacements: Readonly<Record<string, number>>;
}

/** One saved chat, turned into messages but not yet stripped or redacted. */
export interface ImportedChat {
  /** When each answer arrived, to match a chat with older live recordings. Never saved. */
  readonly answeredAt?: readonly number[];
  /** When the last message was written. */
  readonly endedAt: string;
  /** The person's own instruction files, notes and skill lists. Held back, never part of the chat. */
  readonly instructions: readonly string[];
  readonly messages: readonly GenAiInputMessage[];
  readonly model: string;
  readonly picturesLeftOut: number;
  readonly provider: TraceProvider;
  readonly source: HistorySource;
  readonly startedAt: string;
  readonly tokenCountBasis: TokenCountBasis;
  readonly traceId: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

const NonNegativeInteger = Schema.Number.pipe(Schema.int(), Schema.nonNegative());
const GenAiRoleSchema = Schema.Literal("assistant", "system", "tool", "user");
const GenAiMessagePartSchema = Schema.Union(
  Schema.Struct({ content: Schema.String, type: Schema.Literal("text") }),
  Schema.Struct({
    arguments: Schema.Unknown,
    id: Schema.String.pipe(Schema.minLength(1)),
    name: Schema.String.pipe(Schema.minLength(1)),
    type: Schema.Literal("tool_call"),
  }),
  Schema.Struct({
    id: Schema.String.pipe(Schema.minLength(1)),
    response: Schema.Unknown,
    type: Schema.Literal("tool_call_response"),
  })
);
const GenAiInputMessageSchema = Schema.Struct({
  name: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  parts: Schema.Array(GenAiMessagePartSchema),
  role: GenAiRoleSchema,
});
const GenAiOutputMessageSchema = Schema.Struct({
  finish_reason: Schema.String.pipe(Schema.minLength(1)),
  name: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  parts: Schema.Array(GenAiMessagePartSchema),
  role: GenAiRoleSchema,
});
const GenAiToolDefinitionSchema = Schema.Struct({
  description: Schema.optional(Schema.String),
  name: Schema.String.pipe(Schema.minLength(1)),
  parameters: Schema.optional(Schema.Unknown),
  type: Schema.String.pipe(Schema.minLength(1)),
});

const RedactionSchema = Schema.Struct({
  detectorVersion: Schema.Literal(...DETECTOR_VERSIONS),
  profile: Schema.String.pipe(Schema.minLength(1)),
  replacements: Schema.Record({ key: Schema.String, value: NonNegativeInteger }),
});
const WithheldSchema = Schema.Struct({
  agentInstructions: Schema.Struct({
    canonicalHash: Schema.optional(Schema.String),
    ciphertextHash: Schema.optional(Schema.String),
    count: NonNegativeInteger,
  }),
});

const ProviderExchangeTraceSchema = Schema.Struct({
  schema: Schema.Literal(CANONICAL_TRACE_SCHEMA),
  schemaUrl: Schema.Literal(OTEL_GENAI_SCHEMA_URL),
  semconvCommit: Schema.Literal(OTEL_GENAI_SEMCONV_COMMIT),
  span: Schema.Struct({
    attributes: Schema.Struct({
      "gen_ai.input.messages": Schema.optional(Schema.Array(GenAiInputMessageSchema)),
      "gen_ai.operation.name": Schema.Literal("chat"),
      "gen_ai.output.messages": Schema.optional(Schema.Array(GenAiOutputMessageSchema)),
      "gen_ai.provider.name": Schema.Literal("anthropic", "openai"),
      "gen_ai.request.frequency_penalty": Schema.optional(Schema.Number),
      "gen_ai.request.max_tokens": Schema.optional(NonNegativeInteger),
      "gen_ai.request.model": Schema.String.pipe(Schema.minLength(1)),
      "gen_ai.request.presence_penalty": Schema.optional(Schema.Number),
      "gen_ai.request.seed": Schema.optional(Schema.Number.pipe(Schema.int())),
      "gen_ai.request.stop_sequences": Schema.optional(Schema.Array(Schema.String)),
      "gen_ai.request.stream": Schema.optional(Schema.Boolean),
      "gen_ai.request.temperature": Schema.optional(Schema.Number),
      "gen_ai.request.top_p": Schema.optional(Schema.Number),
      "gen_ai.response.finish_reasons": Schema.optional(Schema.Array(Schema.String)),
      "gen_ai.response.id": Schema.optional(Schema.String),
      "gen_ai.response.model": Schema.optional(Schema.String.pipe(Schema.minLength(1))),
      "gen_ai.response.status": Schema.optional(Schema.String),
      "gen_ai.system_instructions": Schema.optional(Schema.Array(GenAiMessagePartSchema)),
      "gen_ai.tool.definitions": Schema.optional(Schema.Array(GenAiToolDefinitionSchema)),
      "gen_ai.usage.cache_creation.input_tokens": Schema.optional(NonNegativeInteger),
      "gen_ai.usage.cache_read.input_tokens": Schema.optional(NonNegativeInteger),
      "gen_ai.usage.input_tokens": NonNegativeInteger,
      "gen_ai.usage.output_tokens": NonNegativeInteger,
      "gen_ai.usage.reasoning.output_tokens": Schema.optional(NonNegativeInteger),
      "openai.api.type": Schema.optional(Schema.Literal("chat_completions", "responses")),
    }),
    kind: Schema.Literal("CLIENT"),
    name: Schema.String.pipe(Schema.minLength(1)),
  }),
  traice: Schema.Struct({
    adapter: Schema.String.pipe(Schema.minLength(1)),
    captureRunId: Schema.optional(Schema.UUID),
    capturedAt: Schema.String.pipe(Schema.minLength(1)),
    client: Schema.String.pipe(Schema.minLength(1)),
    pipelineVersion: Schema.Literal(OTEL_GENAI_PIPELINE_VERSION),
    projectScopeId: Schema.optional(Schema.UUID),
    provenance: Schema.Literal("provider_exchange"),
    providerRequest: Schema.Unknown,
    providerResponse: Schema.Struct({
      body: Schema.Unknown,
      statusCode: NonNegativeInteger,
    }),
    redaction: RedactionSchema,
    traceId: Schema.String.pipe(Schema.minLength(1)),
    withheld: Schema.optional(WithheldSchema),
  }),
});

const ImportedTranscriptTraceSchema = Schema.Struct({
  schema: Schema.Literal(IMPORTED_TRACE_SCHEMA),
  schemaUrl: Schema.Literal(OTEL_GENAI_SCHEMA_URL),
  semconvCommit: Schema.Literal(OTEL_GENAI_SEMCONV_COMMIT),
  span: Schema.Struct({
    attributes: Schema.Struct({
      "gen_ai.input.messages": Schema.Array(GenAiInputMessageSchema),
      "gen_ai.operation.name": Schema.Literal("chat"),
      "gen_ai.provider.name": Schema.Literal("anthropic", "openai", "other"),
      "gen_ai.request.model": Schema.String.pipe(Schema.minLength(1)),
      "gen_ai.usage.input_tokens": NonNegativeInteger,
      "gen_ai.usage.output_tokens": NonNegativeInteger,
    }),
    kind: Schema.Literal("CLIENT"),
    name: Schema.String.pipe(Schema.minLength(1)),
  }),
  traice: Schema.Struct({
    adapter: Schema.String.pipe(Schema.minLength(1)),
    capturedAt: Schema.String.pipe(Schema.minLength(1)),
    client: Schema.String.pipe(Schema.minLength(1)),
    pipelineVersion: Schema.Literal(OTEL_GENAI_PIPELINE_VERSION),
    provenance: Schema.Literal("imported_transcript"),
    redaction: RedactionSchema,
    traceId: Schema.String.pipe(Schema.minLength(1)),
    transcript: Schema.Struct({
      endedAt: Schema.String.pipe(Schema.minLength(1)),
      messageCount: NonNegativeInteger,
      picturesLeftOut: NonNegativeInteger,
      startedAt: Schema.String.pipe(Schema.minLength(1)),
      tokenCountBasis: Schema.Literal("estimated", "reported"),
    }),
    withheld: Schema.optional(WithheldSchema),
  }),
});

export const CanonicalTraceSchema = Schema.Union(
  ProviderExchangeTraceSchema,
  ImportedTranscriptTraceSchema
);

export interface GenAiMessagePart extends Readonly<Record<string, unknown>> {
  readonly type: "text" | "tool_call" | "tool_call_response";
}

export interface GenAiInputMessage extends Readonly<Record<string, unknown>> {
  readonly parts: readonly GenAiMessagePart[];
  readonly role: "assistant" | "system" | "tool" | "user";
}

export interface GenAiOutputMessage extends GenAiInputMessage {
  readonly finish_reason: string;
}

export interface GenAiToolDefinition extends Readonly<Record<string, unknown>> {
  readonly name: string;
  readonly type: string;
}

export interface GenAiSpanAttributes {
  readonly "gen_ai.input.messages"?: readonly GenAiInputMessage[];
  readonly "gen_ai.operation.name": "chat";
  readonly "gen_ai.output.messages"?: readonly GenAiOutputMessage[];
  readonly "gen_ai.provider.name": TraceProvider;
  readonly "gen_ai.request.frequency_penalty"?: number;
  readonly "gen_ai.request.max_tokens"?: number;
  readonly "gen_ai.request.model": string;
  readonly "gen_ai.request.presence_penalty"?: number;
  readonly "gen_ai.request.seed"?: number;
  readonly "gen_ai.request.stop_sequences"?: readonly string[];
  readonly "gen_ai.request.stream"?: boolean;
  readonly "gen_ai.request.temperature"?: number;
  readonly "gen_ai.request.top_p"?: number;
  readonly "gen_ai.response.finish_reasons"?: readonly string[];
  readonly "gen_ai.response.id"?: string;
  readonly "gen_ai.response.model"?: string;
  readonly "gen_ai.response.status"?: string;
  readonly "gen_ai.system_instructions"?: readonly GenAiMessagePart[];
  readonly "gen_ai.tool.definitions"?: readonly GenAiToolDefinition[];
  readonly "gen_ai.usage.cache_creation.input_tokens"?: number;
  readonly "gen_ai.usage.cache_read.input_tokens"?: number;
  readonly "gen_ai.usage.input_tokens": number;
  readonly "gen_ai.usage.output_tokens": number;
  readonly "gen_ai.usage.reasoning.output_tokens"?: number;
  readonly "openai.api.type"?: "chat_completions" | "responses";
}

export interface CanonicalTrace {
  readonly schema: typeof CANONICAL_TRACE_SCHEMA | typeof IMPORTED_TRACE_SCHEMA;
  readonly schemaUrl: typeof OTEL_GENAI_SCHEMA_URL;
  readonly semconvCommit: typeof OTEL_GENAI_SEMCONV_COMMIT;
  readonly span: {
    readonly attributes: GenAiSpanAttributes;
    readonly kind: "CLIENT";
    readonly name: string;
  };
  readonly traice: {
    readonly adapter: string;
    readonly captureRunId?: string;
    readonly capturedAt: string;
    readonly client: string;
    readonly pipelineVersion: typeof OTEL_GENAI_PIPELINE_VERSION;
    readonly projectScopeId?: string;
    readonly provenance: TraceProvenance;
    /** The two halves of the exchange. Only a trace recorded live has them. */
    readonly providerRequest?: unknown;
    readonly providerResponse?: { readonly body: unknown; readonly statusCode: number };
    readonly redaction: RedactionReport;
    readonly traceId: string;
    /** Only an imported chat has this. */
    readonly transcript?: {
      readonly endedAt: string;
      readonly messageCount: number;
      readonly picturesLeftOut: number;
      readonly startedAt: string;
      readonly tokenCountBasis: TokenCountBasis;
    };
    readonly withheld?: { readonly agentInstructions: WithheldAgentInstructions };
  };
}

export type StorageIntegrityAssurance = "provider_checksum" | "full_readback";

export interface SafeUploadReceipt {
  readonly encryptedBytes: number;
  readonly integrityAssurance: StorageIntegrityAssurance;
  readonly objectCommitment: string;
  readonly storageCapabilityProfileId: string;
}

export interface SafeManifest {
  readonly schema: typeof IMPORTED_MANIFEST_SCHEMA | typeof MANIFEST_SCHEMA;
  readonly adapter: string;
  readonly bucketAlias: string;
  readonly canonicalHash: string;
  readonly canonicalTraceSchema: CanonicalTrace["schema"];
  readonly capturePolicyId: string;
  readonly capturedAt: string;
  readonly ciphertextHash: string;
  readonly client: string;
  readonly clientManifestId: string;
  readonly deviceId: string;
  readonly encryptedBytes: number;
  readonly inputTokens: number;
  readonly model: string;
  readonly objectLocatorCommitment: string;
  readonly outputTokens: number;
  readonly otelSchemaUrl: typeof OTEL_GENAI_SCHEMA_URL;
  readonly otelSemconvCommit: typeof OTEL_GENAI_SEMCONV_COMMIT;
  readonly pipelineVersion: typeof OTEL_GENAI_PIPELINE_VERSION;
  readonly policyVersion: string;
  readonly provider: TraceProvider;
  readonly provenance: TraceProvenance;
  readonly projectScopeId?: string;
  readonly redaction: {
    readonly detectorVersion: string;
    readonly profile: string;
    readonly replacementCounts: Readonly<Record<string, number>>;
  };
  readonly signerKeyId: string;
  readonly storageCapabilityProfileId: string;
  readonly storageIntegrityAssurance: StorageIntegrityAssurance;
  readonly storageKind: "s3_compatible";
  /** Only sent for an imported chat. */
  readonly tokenCountBasis?: TokenCountBasis;
  readonly toolCallCount: number;
  readonly verificationTier: "self_attested";
}

export interface SignedSafeManifest {
  readonly manifest: SafeManifest;
  readonly signature: string;
}

export interface CaptureOutcome {
  readonly canonicalHash: string;
  readonly ciphertextHash: string;
  readonly manifest: SignedSafeManifest;
  readonly traceId: string;
}
