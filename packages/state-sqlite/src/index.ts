import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";

import type { MarketplaceManifestSink } from "@traice/capture-core";
import type { CaptureProvider, SignedSafeManifest, TraceProvenance, TraceProvider } from "@traice/domain";
import type { ExchangeLabels, SessionInventoryRow, SessionLabels } from "@traice/session-labels";
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { createFoundChatStore } from "./chats";
import { migrateOperationalState } from "./migrate";
import {
  deliveryObjects,
  type LifecycleState,
  manifestOutbox,
  manifestTombstones,
  multipartUploads,
  operationalSchema,
  operationalState,
  type SafeDetails,
  safeEvents,
  sessionLabels,
  traceLabels,
  traceLifecycle,
} from "./schema";

export * from "./chats";
export * from "./schema";

type PendingManifest = Pick<
  typeof manifestOutbox.$inferSelect,
  "clientManifestId" | "idempotencyKey" | "signedManifest" | "traceId"
>;

export interface SafeEvent {
  readonly createdAt: string;
  readonly details: SafeDetails;
  readonly kind: string;
  readonly sequence: number;
}

export interface SafeTraceSummary {
  readonly capturedAt: string;
  readonly client?: string;
  readonly provenance: TraceProvenance;
  readonly provider?: TraceProvider;
  readonly state: LifecycleState;
  readonly traceId: string;
  readonly updatedAt: string;
}

export interface TraceInventoryOptions {
  readonly client?: string;
  readonly limit: number;
  readonly offset: number;
  readonly provenance?: TraceProvenance;
  readonly provider?: CaptureProvider;
  readonly savedOnly?: boolean;
  readonly since?: string;
  readonly state?: LifecycleState;
}

const safeErrorCode = (error: unknown): string => {
  const message = error instanceof Error ? error.message : "unknown";
  if (message.includes("failed with")) {
    return `remote_${message.replace(/\D/g, "").slice(0, 3) || "error"}`;
  }
  return "remote_unavailable";
};

// Traice takes up to 100 at once, and its database allows 100 values per query.
const MANIFEST_GROUP = 50;

const failedWith = (error: unknown): number | undefined => {
  const status = /failed with (\d{3})$/.exec(error instanceof Error ? error.message : "")?.[1];
  return status === undefined ? undefined : Number(status);
};

/** Traice looked at it and said no. Signed out (401, 403) and busy (429) aren't about the summary. */
const isRefusal = (error: unknown): boolean => {
  const status = failedWith(error);
  return status !== undefined && status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
};

const groupKey = (rows: readonly PendingManifest[]): string =>
  createHash("sha256").update(rows.map((row) => row.clientManifestId).join("\n")).digest("hex");

const boundedLimit = (limit: number, maximum: number) =>
  Math.min(Math.max(limit, 1), maximum);

export const openOperationalState = (path: string) => {
  const sqlite = new Database(path, { create: true, strict: true });
  // It holds folder names and the words someone asked to have removed. SQLite gives
  // its side files the same permissions, so set them before any are made.
  if (path !== ":memory:" && process.platform !== "win32") chmodSync(path, 0o600);
  // Two processes write here, so wait for the other's write instead of failing.
  sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

  const db = drizzle(sqlite, { schema: operationalSchema });
  migrateOperationalState(db);

  const trimEvents = (): void => {
    const retentionCutoff = db
      .select({ sequence: safeEvents.sequence })
      .from(safeEvents)
      .orderBy(desc(safeEvents.sequence))
      .limit(1)
      .offset(499)
      .get();
    if (retentionCutoff) {
      db.delete(safeEvents).where(lt(safeEvents.sequence, retentionCutoff.sequence)).run();
    }
  };

  const recordEvent = (kind: string, details: SafeDetails = {}): void => {
    db.insert(safeEvents)
      .values({ createdAt: Date.now(), kind, safeDetails: details })
      .run();
    trimEvents();
  };

  const recordObserved = (traceId: string, capturedAt: string, context: {
    readonly captureRunId?: string;
    readonly chatKey?: string;
    readonly client?: string;
    readonly projectScopeId?: string;
    readonly provenance?: TraceProvenance;
    readonly provider?: TraceProvider;
  } = {}): void => {
    db.insert(traceLifecycle)
      .values({
        capturedAt,
        ...context,
        state: "observed",
        traceId,
        updatedAt: Date.now(),
      })
      .onConflictDoNothing({ target: traceLifecycle.traceId })
      .run();
    recordEvent("queue.changed", { state: "observed" });
  };

  const recordEncrypted = (
    traceId: string,
    canonicalHash: string,
    ciphertextHash: string
  ): void => {
    db.update(traceLifecycle)
      .set({
        canonicalHash,
        ciphertextHash,
        state: "encrypted",
        updatedAt: Date.now(),
      })
      .where(eq(traceLifecycle.traceId, traceId))
      .run();
  };

  const recordFailure = (traceId: string, stage: string, code: string): void => {
    db.update(traceLifecycle)
      .set({
        failureStage: stage,
        safeErrorCode: code,
        state: "failed",
        updatedAt: Date.now(),
      })
      .where(eq(traceLifecycle.traceId, traceId))
      .run();
    recordEvent("queue.changed", { safeErrorCode: code, stage, state: "failed" });
  };

  const recordManifestPending = (traceId: string, clientManifestId: string): void => {
    db.update(traceLifecycle)
      .set({
        clientManifestId,
        state: "manifest_pending",
        updatedAt: Date.now(),
      })
      .where(eq(traceLifecycle.traceId, traceId))
      .run();
  };

  const recordCommitted = (traceId: string): void => {
    db.update(traceLifecycle)
      .set({ state: "committed", updatedAt: Date.now() })
      .where(eq(traceLifecycle.traceId, traceId))
      .run();
    recordEvent("manifest.committed", { committed: true });
  };

  const pendingRows = (): readonly PendingManifest[] =>
    db
      .select({
        clientManifestId: manifestOutbox.clientManifestId,
        idempotencyKey: manifestOutbox.idempotencyKey,
        signedManifest: manifestOutbox.signedManifest,
        traceId: manifestOutbox.traceId,
      })
      .from(manifestOutbox)
      .where(isNull(manifestOutbox.committedAt))
      .orderBy(asc(manifestOutbox.createdAt))
      .all();

  const enqueue = (idempotencyKey: string, signed: SignedSafeManifest): void => {
    const now = Date.now();
    const existing = db
      .select({ traceId: traceLifecycle.traceId })
      .from(traceLifecycle)
      .where(eq(traceLifecycle.clientManifestId, signed.manifest.clientManifestId))
      .limit(1)
      .get();
    const traceId = existing?.traceId ?? signed.manifest.clientManifestId;

    db.transaction((tx) => {
      if (!existing) {
        tx.insert(traceLifecycle)
          .values({
            canonicalHash: signed.manifest.canonicalHash,
            capturedAt: signed.manifest.capturedAt,
            ciphertextHash: signed.manifest.ciphertextHash,
            client: signed.manifest.client,
            clientManifestId: signed.manifest.clientManifestId,
            state: "manifest_pending",
            ...(signed.manifest.projectScopeId === undefined
              ? {}
              : { projectScopeId: signed.manifest.projectScopeId }),
            provenance: signed.manifest.provenance,
            provider: signed.manifest.provider,
            traceId,
            updatedAt: now,
          })
          .onConflictDoNothing({ target: traceLifecycle.traceId })
          .run();
        tx.insert(safeEvents)
          .values({
            createdAt: now,
            kind: "queue.changed",
            safeDetails: { state: "observed" },
          })
          .run();
      }
      tx.insert(manifestOutbox)
        .values({
          clientManifestId: signed.manifest.clientManifestId,
          createdAt: now,
          idempotencyKey,
          signedManifest: signed,
          traceId,
        })
        .onConflictDoNothing({ target: manifestOutbox.clientManifestId })
        .run();
    });
    if (!existing) {
      trimEvents();
    }
  };

  const markCommitted = (row: PendingManifest): void => {
    const now = Date.now();
    db.transaction((tx) => {
      tx.update(manifestOutbox)
        .set({ committedAt: now, safeErrorCode: null })
        .where(
          and(
            eq(manifestOutbox.clientManifestId, row.clientManifestId),
            isNull(manifestOutbox.committedAt)
          )
        )
        .run();
      tx.update(traceLifecycle)
        .set({ state: "committed", updatedAt: now })
        .where(eq(traceLifecycle.traceId, row.traceId))
        .run();
    });
  };

  const markAttemptFailed = (row: PendingManifest, error: unknown): void => {
    db.update(manifestOutbox)
      .set({
        attemptCount: sql`${manifestOutbox.attemptCount} + 1`,
        lastAttemptAt: Date.now(),
        safeErrorCode: safeErrorCode(error),
      })
      .where(
        and(
          eq(manifestOutbox.clientManifestId, row.clientManifestId),
          isNull(manifestOutbox.committedAt)
        )
      )
      .run();
  };

  const submitRow = async (
    remote: MarketplaceManifestSink,
    row: PendingManifest
  ): Promise<void> => {
    try {
      await remote.submit({
        idempotencyKey: row.idempotencyKey,
        manifests: [row.signedManifest],
      });
      markCommitted(row);
    } catch (error) {
      markAttemptFailed(row, error);
      throw error;
    }
  };

  return {
    chats: createFoundChatStore(db),
    /** Small non-secret settings the app keeps, such as how far onboarding got. */
    readSetting: (key: string): string | undefined =>
      db
        .select({ value: operationalState.value })
        .from(operationalState)
        .where(eq(operationalState.key, key))
        .get()?.value,
    saveSetting: (key: string, value: string): void => {
      const row = { updatedAt: Date.now(), value };
      db.insert(operationalState)
        .values({ key, ...row })
        .onConflictDoUpdate({ set: row, target: operationalState.key })
        .run();
    },
    /** Puts a signed summary in the outbox without trying to send it. */
    queueManifest: enqueue,
    /** Counts of saved traces by where they came from. */
    savedCounts: (): Readonly<Record<TraceProvenance, number>> => {
      const rows = db
        .select({ provenance: traceLifecycle.provenance, total: count() })
        .from(traceLifecycle)
        .where(inArray(traceLifecycle.state, ["encrypted", "manifest_pending", "committed"]))
        .groupBy(traceLifecycle.provenance)
        .all();
      const total = (provenance: TraceProvenance) =>
        rows.find((row) => row.provenance === provenance)?.total ?? 0;
      return {
        imported_transcript: total("imported_transcript"),
        provider_exchange: total("provider_exchange"),
      };
    },
    // Labels for one trace and the session it belongs to, for local display.
    labelsForTrace: (traceId: string): {
      readonly exchange?: ExchangeLabels;
      readonly session?: SessionLabels;
    } => {
      const row = db
        .select({ labels: traceLabels.labels, sessionKey: traceLabels.sessionKey })
        .from(traceLabels)
        .where(eq(traceLabels.traceId, traceId))
        .get();
      if (!row) return {};
      const session = db
        .select({ labels: sessionLabels.labels })
        .from(sessionLabels)
        .where(eq(sessionLabels.sessionKey, row.sessionKey))
        .get();
      return { exchange: row.labels, ...(session ? { session: session.labels } : {}) };
    },
    savedSessionLabels: (sessionKey: string): SessionLabels | undefined =>
      db
        .select({ labels: sessionLabels.labels })
        .from(sessionLabels)
        .where(eq(sessionLabels.sessionKey, sessionKey))
        .get()?.labels,
    recordSessionLabels: (input: {
      readonly labels: SessionLabels;
      readonly projectScopeId?: string;
      readonly sessionKey: string;
    }): void => {
      const now = Date.now();
      const values = {
        closedAt: input.labels.closed ? now : null,
        labelerVersion: input.labels.labelerVersion,
        labels: input.labels,
        projectScopeId: input.projectScopeId ?? null,
        updatedAt: now,
      };
      db.insert(sessionLabels)
        .values({ ...values, sessionKey: input.sessionKey })
        .onConflictDoUpdate({ set: values, target: sessionLabels.sessionKey })
        .run();
    },
    recordTraceLabels: (input: {
      readonly labels: ExchangeLabels;
      readonly sessionKey: string;
      readonly traceId: string;
    }): void => {
      const values = {
        labelerVersion: input.labels.labelerVersion,
        labels: input.labels,
        sessionKey: input.sessionKey,
        updatedAt: Date.now(),
      };
      db.insert(traceLabels)
        .values({ ...values, traceId: input.traceId })
        .onConflictDoUpdate({ set: values, target: traceLabels.traceId })
        .run();
    },
    // Session rollups with the number of committed manifests behind each, for
    // inventory filter dimensions.
    sessionInventory: (): readonly (SessionInventoryRow & { readonly projectScopeId?: string })[] =>
      db
        .select({
          labels: sessionLabels.labels,
          manifestCount: count(manifestOutbox.clientManifestId),
          projectScopeId: sessionLabels.projectScopeId,
        })
        .from(sessionLabels)
        .innerJoin(traceLabels, eq(traceLabels.sessionKey, sessionLabels.sessionKey))
        .innerJoin(
          manifestOutbox,
          and(eq(manifestOutbox.traceId, traceLabels.traceId), isNotNull(manifestOutbox.committedAt))
        )
        .groupBy(sessionLabels.sessionKey)
        .all()
        .map((row) => ({
          labels: row.labels,
          manifestCount: row.manifestCount,
          ...(row.projectScopeId === null ? {} : { projectScopeId: row.projectScopeId }),
        })),
    close: () => sqlite.close(),
    committedManifests: (limit = 10_000): readonly SignedSafeManifest[] =>
      db
        .select({ signedManifest: manifestOutbox.signedManifest })
        .from(manifestOutbox)
        .where(isNotNull(manifestOutbox.committedAt))
        .orderBy(asc(manifestOutbox.committedAt))
        .limit(boundedLimit(limit, 10_000))
        .all()
        .map((row) => row.signedManifest),
    counts: () => ({
      committed:
        db
          .select({ value: count() })
          .from(manifestOutbox)
          .where(isNotNull(manifestOutbox.committedAt))
          .get()?.value ?? 0,
      pending:
        db
          .select({ value: count() })
          .from(manifestOutbox)
          .where(isNull(manifestOutbox.committedAt))
          .get()?.value ?? 0,
    }),
    createDurableManifestSink: (remote: MarketplaceManifestSink): MarketplaceManifestSink => ({
      submit: async (input) => {
        for (const signed of input.manifests) {
          enqueue(input.idempotencyKey, signed);
        }
        const manifestIds = new Set(
          input.manifests.map((signed) => signed.manifest.clientManifestId)
        );
        for (const row of pendingRows().filter((pending) =>
          manifestIds.has(pending.clientManifestId)
        )) {
          await submitRow(remote, row);
        }
      },
    }),
    eventsAfter: (sequence = 0): readonly SafeEvent[] =>
      db
        .select()
        .from(safeEvents)
        .where(gt(safeEvents.sequence, sequence))
        .orderBy(asc(safeEvents.sequence))
        .limit(100)
        .all()
        .map((row) => ({
          createdAt: new Date(row.createdAt).toISOString(),
          details: row.safeDetails,
          kind: row.kind,
          sequence: row.sequence,
        })),
    expiredDeliveryObjects: (at = Date.now()): readonly {
      readonly ciphertextHash: string;
      readonly expiresAt: string;
    }[] =>
      db
        .select({
          ciphertextHash: deliveryObjects.ciphertextHash,
          expiresAt: deliveryObjects.expiresAt,
        })
        .from(deliveryObjects)
        .where(
          and(isNull(deliveryObjects.deletedAt), lte(deliveryObjects.expiresAt, at))
        )
        .orderBy(asc(deliveryObjects.expiresAt))
        .all()
        .map((row) => ({
          ciphertextHash: row.ciphertextHash,
          expiresAt: new Date(row.expiresAt).toISOString(),
        })),
    integrityCheck: () =>
      sqlite
        .query<{ readonly integrity_check: string }, []>("PRAGMA integrity_check")
        .get()?.integrity_check === "ok",
    lifecycleState: (traceId: string): LifecycleState | undefined =>
      db
        .select({ state: traceLifecycle.state })
        .from(traceLifecycle)
        .where(eq(traceLifecycle.traceId, traceId))
        .limit(1)
        .get()?.state,
    markDeliveryObjectDeleted: (ciphertextHash: string): void => {
      db.update(deliveryObjects)
        .set({ deletedAt: Date.now() })
        .where(eq(deliveryObjects.ciphertextHash, ciphertextHash))
        .run();
    },
    multipartJournal: {
      clear: (ciphertextHash: string): void => {
        db.delete(multipartUploads)
          .where(eq(multipartUploads.ciphertextHash, ciphertextHash))
          .run();
      },
      load: (
        ciphertextHash: string
      ):
        | {
            readonly parts: typeof multipartUploads.$inferSelect.parts;
            readonly uploadId: string;
          }
        | undefined => {
        const row = db
          .select({ parts: multipartUploads.parts, uploadId: multipartUploads.uploadId })
          .from(multipartUploads)
          .where(eq(multipartUploads.ciphertextHash, ciphertextHash))
          .limit(1)
          .get();
        return row ? { parts: row.parts, uploadId: row.uploadId } : undefined;
      },
      recordPart: (ciphertextHash: string, partNumber: number, eTag: string): void => {
        const current = db
          .select({ parts: multipartUploads.parts })
          .from(multipartUploads)
          .where(eq(multipartUploads.ciphertextHash, ciphertextHash))
          .limit(1)
          .get();
        if (!current) {
          throw new Error("Multipart upload journal is missing");
        }
        const parts = [
          ...current.parts.filter((part) => part.partNumber !== partNumber),
          { eTag, partNumber },
        ].sort((left, right) => left.partNumber - right.partNumber);
        db.update(multipartUploads)
          .set({ parts, updatedAt: Date.now() })
          .where(eq(multipartUploads.ciphertextHash, ciphertextHash))
          .run();
      },
      start: (ciphertextHash: string, uploadId: string): void => {
        const now = Date.now();
        db.insert(multipartUploads)
          .values({ ciphertextHash, parts: [], updatedAt: now, uploadId })
          .onConflictDoUpdate({
            set: { parts: [], updatedAt: now, uploadId },
            target: multipartUploads.ciphertextHash,
          })
          .run();
      },
    },
    ownerTrace: (
      selector: string,
      prefix: string
    ):
      | {
          readonly canonicalHash: string;
          readonly ciphertextHash: string;
          readonly traceId: string;
        }
      | undefined => {
      const normalizedPrefix = prefix.replace(/^\/+|\/+$/g, "");
      const objectMatch = /(?:^|\/)objects\/v1\/([a-f0-9]{2})\/([a-f0-9]{64})\.trce$/.exec(selector);
      let ciphertextHash: string | undefined;
      if (objectMatch) {
        const hash = objectMatch[2]!;
        const expected = `${normalizedPrefix ? `${normalizedPrefix}/` : ""}objects/v1/${hash.slice(0, 2)}/${hash}.trce`;
        if (objectMatch[1] !== hash.slice(0, 2) || selector !== expected) return undefined;
        ciphertextHash = hash;
      } else if (/^[a-f0-9]{64}$/.test(selector)) {
        ciphertextHash = selector;
      }
      const row = db
        .select({
          canonicalHash: traceLifecycle.canonicalHash,
          ciphertextHash: traceLifecycle.ciphertextHash,
          traceId: traceLifecycle.traceId,
        })
        .from(traceLifecycle)
        .where(
          ciphertextHash
            ? eq(traceLifecycle.ciphertextHash, ciphertextHash)
            : eq(traceLifecycle.traceId, selector)
        )
        .limit(1)
        .get();
      if (!row?.canonicalHash || !row.ciphertextHash) return undefined;
      return {
        canonicalHash: row.canonicalHash,
        ciphertextHash: row.ciphertextHash,
        traceId: row.traceId,
      };
    },
    pendingManifests: (): readonly SignedSafeManifest[] =>
      pendingRows().map((row) => row.signedManifest),
    replacePendingManifest: (signed: SignedSafeManifest): void => {
      db.update(manifestOutbox)
        .set({ signedManifest: signed })
        .where(
          and(
            eq(manifestOutbox.clientManifestId, signed.manifest.clientManifestId),
            isNull(manifestOutbox.committedAt)
          )
        )
        .run();
    },
    /**
     * Sends everything waiting, oldest first. A refused group is retried one at a
     * time, so one bad summary can't hold back the rest; any other failure stops here.
     */
    reconcile: async (
      remote: MarketplaceManifestSink,
      onProgress?: (sent: number) => void
    ): Promise<number> => {
      let committed = 0;
      const sent = (rows: readonly PendingManifest[]) => {
        for (const row of rows) markCommitted(row);
        committed += rows.length;
        onProgress?.(committed);
      };
      const pending = pendingRows();
      for (let start = 0; start < pending.length; start += MANIFEST_GROUP) {
        const group = pending.slice(start, start + MANIFEST_GROUP);
        if (group.length > 1) {
          try {
            await remote.submit({
              idempotencyKey: `group:${groupKey(group)}`,
              manifests: group.map((row) => row.signedManifest),
            });
            sent(group);
            continue;
          } catch (error) {
            if (!isRefusal(error)) {
              for (const row of group) markAttemptFailed(row, error);
              throw error;
            }
          }
        }
        for (const row of group) {
          try {
            await remote.submit({ idempotencyKey: row.idempotencyKey, manifests: [row.signedManifest] });
            sent([row]);
          } catch (error) {
            // Traice already has this one, from a reply that never arrived.
            if (failedWith(error) === 409) {
              sent([row]);
              continue;
            }
            markAttemptFailed(row, error);
            if (!isRefusal(error)) throw error;
          }
        }
      }
      return committed;
    },
    recordCommitted,
    recordDeliveryObject: (ciphertextHash: string, expiresAt: string): void => {
      const expiry = Date.parse(expiresAt);
      if (!Number.isFinite(expiry)) {
        throw new Error("Delivery object expiry is invalid");
      }
      db.insert(deliveryObjects)
        .values({ ciphertextHash, createdAt: Date.now(), expiresAt: expiry })
        .onConflictDoNothing({ target: deliveryObjects.ciphertextHash })
        .run();
    },
    recordEncrypted,
    recordEvent,
    recordFailure,
    recordManifestPending,
    recordObserved,
    tombstoneTrace: (
      traceId: string,
      clientManifestId: string,
      reasonCode: string
    ): void => {
      db.transaction((tx) => {
        tx.insert(manifestTombstones)
          .values({
            clientManifestId,
            safeReasonCode: reasonCode,
            tombstonedAt: Date.now(),
          })
          .onConflictDoNothing({ target: manifestTombstones.clientManifestId })
          .run();
        tx.delete(manifestOutbox)
          .where(eq(manifestOutbox.clientManifestId, clientManifestId))
          .run();
        tx.delete(traceLabels).where(eq(traceLabels.traceId, traceId)).run();
        tx.delete(traceLifecycle).where(eq(traceLifecycle.traceId, traceId)).run();
      });
      recordEvent("manifest.tombstoned", { deleted: true });
    },
    /** Any trace that reached the seller's storage, sent to Traice or not. */
    savedTrace: (
      traceId: string
    ): { readonly ciphertextHash: string; readonly clientManifestId?: string; readonly isOnTraice: boolean } | undefined => {
      const row = db
        .select({
          ciphertextHash: traceLifecycle.ciphertextHash,
          clientManifestId: traceLifecycle.clientManifestId,
          committedAt: manifestOutbox.committedAt,
        })
        .from(traceLifecycle)
        .leftJoin(manifestOutbox, eq(manifestOutbox.clientManifestId, traceLifecycle.clientManifestId))
        .where(eq(traceLifecycle.traceId, traceId))
        .get();
      if (!row?.ciphertextHash) return undefined;
      return {
        ciphertextHash: row.ciphertextHash,
        ...(row.clientManifestId ? { clientManifestId: row.clientManifestId } : {}),
        isOnTraice: row.committedAt !== null,
      };
    },
    traceTotal: (provenance?: TraceProvenance): number =>
      db
        .select({ value: count() })
        .from(traceLifecycle)
        .where(provenance ? eq(traceLifecycle.provenance, provenance) : undefined)
        .get()?.value ?? 0,
    traceObject: (
      traceId: string
    ):
      | {
          readonly ciphertextHash: string;
          readonly clientManifestId: string;
          readonly signedManifest: SignedSafeManifest;
          readonly traceId: string;
        }
      | undefined => {
      const row = db
        .select({
          ciphertextHash: traceLifecycle.ciphertextHash,
          clientManifestId: traceLifecycle.clientManifestId,
          signedManifest: manifestOutbox.signedManifest,
          traceId: traceLifecycle.traceId,
        })
        .from(traceLifecycle)
        .innerJoin(
          manifestOutbox,
          eq(manifestOutbox.clientManifestId, traceLifecycle.clientManifestId)
        )
        .where(
          and(
            eq(traceLifecycle.traceId, traceId),
            eq(traceLifecycle.state, "committed")
          )
        )
        .limit(1)
        .get();
      if (!row?.ciphertextHash || !row.clientManifestId) {
        return undefined;
      }
      return {
        ciphertextHash: row.ciphertextHash,
        clientManifestId: row.clientManifestId,
        signedManifest: row.signedManifest,
        traceId: row.traceId,
      };
    },
    traceInventory: (options: TraceInventoryOptions): readonly SafeTraceSummary[] => {
      const conditions = [
        ...(options.savedOnly ? [inArray(traceLifecycle.state, ["encrypted", "manifest_pending", "committed"])] : []),
        ...(options.state ? [eq(traceLifecycle.state, options.state)] : []),
        ...(options.provider ? [eq(traceLifecycle.provider, options.provider)] : []),
        ...(options.provenance ? [eq(traceLifecycle.provenance, options.provenance)] : []),
        ...(options.client ? [eq(traceLifecycle.client, options.client)] : []),
        ...(options.since ? [gte(traceLifecycle.capturedAt, options.since)] : []),
      ];
      return db
        .select({
          capturedAt: traceLifecycle.capturedAt,
          client: traceLifecycle.client,
          provenance: traceLifecycle.provenance,
          provider: traceLifecycle.provider,
          state: traceLifecycle.state,
          traceId: traceLifecycle.traceId,
          updatedAt: traceLifecycle.updatedAt,
        })
        .from(traceLifecycle)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(traceLifecycle.capturedAt), asc(traceLifecycle.traceId))
        .limit(options.limit)
        .offset(options.offset)
        .all()
        .map((row) => ({
          capturedAt: row.capturedAt,
          ...(row.client ? { client: row.client } : {}),
          provenance: row.provenance,
          ...(row.provider ? { provider: row.provider } : {}),
          state: row.state,
          traceId: row.traceId,
          updatedAt: new Date(row.updatedAt).toISOString(),
        }));
    },
    traces: (limit = 50, offset = 0): readonly SafeTraceSummary[] =>
      db
        .select({
          capturedAt: traceLifecycle.capturedAt,
          client: traceLifecycle.client,
          provenance: traceLifecycle.provenance,
          provider: traceLifecycle.provider,
          state: traceLifecycle.state,
          traceId: traceLifecycle.traceId,
          updatedAt: traceLifecycle.updatedAt,
        })
        .from(traceLifecycle)
        .orderBy(desc(traceLifecycle.updatedAt))
        .limit(boundedLimit(limit, 100))
        .offset(Math.max(offset, 0))
        .all()
        .map((row) => ({
          capturedAt: row.capturedAt,
          ...(row.client ? { client: row.client } : {}),
          provenance: row.provenance,
          ...(row.provider ? { provider: row.provider } : {}),
          state: row.state,
          traceId: row.traceId,
          updatedAt: new Date(row.updatedAt).toISOString(),
        })),
  };
};
