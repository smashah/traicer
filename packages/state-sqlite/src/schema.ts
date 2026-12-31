import type { HistorySource, SignedSafeManifest, TokenCountBasis } from "@traice/domain";
import type { ExchangeLabels, SessionLabels } from "@traice/session-labels";
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const lifecycleStates = [
  "observed",
  "encrypted",
  "manifest_pending",
  "committed",
  "failed",
] as const;

export type LifecycleState = (typeof lifecycleStates)[number];

export type SafeDetails = Readonly<Record<string, boolean | number | string>>;

export interface MultipartPart {
  readonly eTag: string;
  readonly partNumber: number;
}

export const operationalState = sqliteTable("operational_state", {
  key: text("key").primaryKey(),
  updatedAt: integer("updated_at").notNull(),
  value: text("value").notNull(),
});

export const safeAuditEvents = sqliteTable("safe_audit_events", {
  action: text("action").notNull(),
  createdAt: integer("created_at").notNull(),
  id: text("id").primaryKey(),
  safeDetails: text("safe_details", { mode: "json" }).$type<SafeDetails>().notNull(),
});

export const traceLifecycle = sqliteTable(
  "trace_lifecycle",
  {
    // A one-way code for the tool's own session, so one chat is never saved twice.
    chatKey: text("chat_key"),
    canonicalHash: text("canonical_hash"),
    captureRunId: text("capture_run_id"),
    capturedAt: text("captured_at").notNull(),
    ciphertextHash: text("ciphertext_hash"),
    clientManifestId: text("client_manifest_id"),
    client: text("client"),
    failureStage: text("failure_stage"),
    safeErrorCode: text("safe_error_code"),
    projectScopeId: text("project_scope_id"),
    provenance: text("provenance", { enum: ["provider_exchange", "imported_transcript"] })
      .notNull()
      .default("provider_exchange"),
    provider: text("provider", { enum: ["anthropic", "openai", "other"] }),
    state: text("state", { enum: lifecycleStates }).notNull(),
    traceId: text("trace_id").primaryKey(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("trace_lifecycle_project_scope_idx").on(table.projectScopeId, table.capturedAt),
    index("trace_lifecycle_chat_key_idx").on(table.chatKey),
    check(
      "trace_lifecycle_state_check",
      sql`${table.state} in ('observed', 'encrypted', 'manifest_pending', 'committed', 'failed')`
    ),
  ]
);

export const manifestOutbox = sqliteTable(
  "manifest_outbox",
  {
    attemptCount: integer("attempt_count").notNull().default(0),
    clientManifestId: text("client_manifest_id").primaryKey(),
    committedAt: integer("committed_at"),
    createdAt: integer("created_at").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    lastAttemptAt: integer("last_attempt_at"),
    safeErrorCode: text("safe_error_code"),
    signedManifest: text("signed_manifest_json", { mode: "json" })
      .$type<SignedSafeManifest>()
      .notNull(),
    traceId: text("trace_id")
      .notNull()
      .references(() => traceLifecycle.traceId),
  },
  (table) => [
    uniqueIndex("manifest_outbox_idempotency_idx").on(table.idempotencyKey),
    index("manifest_outbox_pending_idx").on(table.committedAt, table.createdAt),
  ]
);

export const safeEvents = sqliteTable(
  "safe_events",
  {
    createdAt: integer("created_at").notNull(),
    kind: text("kind").notNull(),
    safeDetails: text("safe_details", { mode: "json" }).$type<SafeDetails>().notNull(),
    sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  },
  (table) => [index("safe_events_created_idx").on(table.createdAt)]
);

export const deliveryObjects = sqliteTable(
  "delivery_objects",
  {
    ciphertextHash: text("ciphertext_hash").primaryKey(),
    createdAt: integer("created_at").notNull(),
    deletedAt: integer("deleted_at"),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [index("delivery_objects_expiry_idx").on(table.deletedAt, table.expiresAt)]
);

export const manifestTombstones = sqliteTable("manifest_tombstones", {
  clientManifestId: text("client_manifest_id").primaryKey(),
  safeReasonCode: text("safe_reason_code").notNull(),
  tombstonedAt: integer("tombstoned_at").notNull(),
});

export const multipartUploads = sqliteTable("multipart_uploads", {
  ciphertextHash: text("ciphertext_hash").primaryKey(),
  parts: text("parts_json", { mode: "json" })
    .$type<readonly MultipartPart[]>()
    .notNull()
    .default(sql`'[]'`),
  updatedAt: integer("updated_at").notNull(),
  uploadId: text("upload_id").notNull(),
});

// Derived session labels. They hold enum values, numbers and booleans only
// (enforced by @traice/session-labels), never trace text.
export const traceLabels = sqliteTable(
  "trace_labels",
  {
    labelerVersion: text("labeler_version").notNull(),
    labels: text("labels_json", { mode: "json" }).$type<ExchangeLabels>().notNull(),
    sessionKey: text("session_key").notNull(),
    traceId: text("trace_id").primaryKey(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("trace_labels_session_idx").on(table.sessionKey)]
);

export const sessionLabels = sqliteTable(
  "session_labels",
  {
    closedAt: integer("closed_at"),
    labelerVersion: text("labeler_version").notNull(),
    labels: text("labels_json", { mode: "json" }).$type<SessionLabels>().notNull(),
    projectScopeId: text("project_scope_id"),
    sessionKey: text("session_key").primaryKey(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("session_labels_scope_idx").on(table.projectScopeId)]
);

export const chatSaveStates = ["queued", "saving", "failed"] as const;
export type ChatSaveState = (typeof chatSaveStates)[number];

/**
 * Chats other tools left on this computer. It holds where each one is and what a
 * check counted, never a title, a message or anything else from inside it.
 */
export const foundChats = sqliteTable(
  "found_chats",
  {
    chatKey: text("chat_key").primaryKey(),
    // Set when a check has read the whole chat. Cleared when the file changes.
    checkedAt: integer("checked_at"),
    // What the person decided. Nothing is chosen until they do.
    choice: text("choice", { enum: ["selected", "skipped"] }),
    endedAt: integer("ended_at").notNull(),
    failureCode: text("failure_code"),
    fileModifiedAt: integer("file_modified_at").notNull(),
    // How to find the chat again: a path, or an ID inside a database or export.
    location: text("location").notNull(),
    messageCount: integer("message_count"),
    // Folder the work was in, so chats can be grouped and left out by project.
    project: text("project"),
    removed: text("removed_json", { mode: "json" }).$type<Readonly<Record<string, number>>>(),
    saveState: text("save_state", { enum: chatSaveStates }),
    seenAt: integer("seen_at").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    source: text("source").$type<HistorySource>().notNull(),
    startedAt: integer("started_at").notNull(),
    tokenCount: integer("token_count"),
    tokenCountBasis: text("token_count_basis").$type<TokenCountBasis>(),
    traceId: text("trace_id"),
    warnings: text("warnings_json", { mode: "json" }).$type<readonly string[]>(),
  },
  (table) => [
    index("found_chats_project_idx").on(table.project, table.endedAt),
    index("found_chats_ended_idx").on(table.endedAt),
    index("found_chats_location_idx").on(table.source, table.location),
    index("found_chats_save_idx").on(table.saveState),
  ]
);

/** Words the person asked to have removed: from one chat, or from all of them. */
export const chosenWords = sqliteTable(
  "chosen_words",
  {
    // Empty for a word that applies to every chat.
    chatKey: text("chat_key").notNull().default(""),
    createdAt: integer("created_at").notNull(),
    word: text("word").notNull(),
  },
  (table) => [uniqueIndex("chosen_words_unique").on(table.chatKey, table.word)]
);

export const operationalSchema = {
  chosenWords,
  foundChats,
  deliveryObjects,
  manifestOutbox,
  manifestTombstones,
  multipartUploads,
  operationalState,
  safeAuditEvents,
  safeEvents,
  sessionLabels,
  traceLabels,
  traceLifecycle,
};
