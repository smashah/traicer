import type { HistorySource, TokenCountBasis } from "@traice/domain";
import { and, asc, count, desc, eq, inArray, isNull, lt, max, min, ne, type SQL, sql, sum } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { type ChatSaveState, chosenWords, foundChats, type operationalSchema, traceLifecycle } from "./schema";

/** What a scan learns about a chat without reading the whole of it. */
export interface FoundChat {
  readonly chatKey: string;
  readonly endedAt: number;
  readonly fileModifiedAt: number;
  readonly location: string;
  readonly project?: string;
  readonly sizeBytes: number;
  readonly source: HistorySource;
  readonly startedAt: number;
}

/** `saved` was imported from here. `recorded` means Traicer already has it from a live recording. */
export type ChatStatus = "checked" | "found" | "recorded" | "saved" | ChatSaveState;

export interface FoundChatRow extends FoundChat {
  readonly choice?: "selected" | "skipped";
  readonly failureCode?: string;
  readonly messageCount?: number;
  readonly removed?: Readonly<Record<string, number>>;
  readonly status: ChatStatus;
  readonly traceId?: string;
  readonly warnings?: readonly string[];
}

export interface ChatFilter {
  readonly chatKeys?: readonly string[];
  readonly choice?: "selected" | "skipped";
  readonly flagged?: boolean;
  /** `null` finds chats that have no project. */
  readonly project?: string | null;
  readonly since?: number;
  readonly source?: HistorySource;
  readonly status?: ChatStatus;
  readonly until?: number;
}

export interface ProjectSummary {
  readonly chats: number;
  readonly endedAt: number;
  readonly project: string | null;
  readonly remaining: number;
  readonly saved: number;
  readonly selected: number;
  readonly sizeBytes: number;
  readonly sources: readonly HistorySource[];
  readonly startedAt: number;
}

export interface ChatCheck {
  readonly messageCount: number;
  readonly removed: Readonly<Record<string, number>>;
  readonly usage?: { readonly basis: TokenCountBasis; readonly tokens: number };
  readonly warnings: readonly string[];
}

type ChatTotal =
  | "chats" | "failed" | "flagged" | "queued" | "recorded" | "saved" | "selected"
  | "selectedBytes" | "selectedChecked" | "sizeBytes" | "skipped"
  | "countedChats" | "estimatedChats" | "pendingChats" | "tokens";

const LEFT_OUT = "left_out";
const KEYS_PER_QUERY = 500;

// Anything past encryption is in the seller's storage. An import only counts once
// its summary is written too, so a crash in between is picked up again.
const isSaved = sql<number>`exists (
  select 1 from ${traceLifecycle}
  where ${traceLifecycle.chatKey} = ${foundChats.chatKey}
    and ${traceLifecycle.provenance} = 'imported_transcript'
    and ${traceLifecycle.state} in ('manifest_pending', 'committed')
)`;
const isRecorded = sql<number>`exists (
  select 1 from ${traceLifecycle}
  where ${traceLifecycle.chatKey} = ${foundChats.chatKey}
    and ${traceLifecycle.provenance} = 'provider_exchange'
    and ${traceLifecycle.state} in ('encrypted', 'manifest_pending', 'committed')
)`;
const status = sql<ChatStatus>`case
  when ${isSaved} then 'saved'
  when ${isRecorded} then 'recorded'
  when ${foundChats.saveState} is not null then ${foundChats.saveState}
  when ${foundChats.checkedAt} is not null then 'checked'
  else 'found'
end`;
const canStillSave = sql`${status} not in ('saved', 'recorded')`;

export const createFoundChatStore = (db: BunSQLiteDatabase<typeof operationalSchema>) => {
  const where = (filter: ChatFilter): SQL | undefined =>
    and(
      ...(filter.chatKeys ? [inArray(foundChats.chatKey, [...filter.chatKeys])] : []),
      ...(filter.choice ? [eq(foundChats.choice, filter.choice)] : []),
      ...(filter.flagged ? [sql`json_array_length(${foundChats.warnings}) > 0`] : []),
      ...(filter.project === undefined
        ? []
        : [filter.project === null ? isNull(foundChats.project) : eq(foundChats.project, filter.project)]),
      ...(filter.since === undefined ? [] : [sql`${foundChats.endedAt} >= ${filter.since}`]),
      ...(filter.until === undefined ? [] : [sql`${foundChats.endedAt} < ${filter.until}`]),
      ...(filter.source ? [eq(foundChats.source, filter.source)] : []),
      ...(filter.status ? [sql`${status} = ${filter.status}`] : [])
    );

  const select = () =>
    db
      .select({
        chatKey: foundChats.chatKey,
        choice: foundChats.choice,
        endedAt: foundChats.endedAt,
        failureCode: foundChats.failureCode,
        fileModifiedAt: foundChats.fileModifiedAt,
        location: foundChats.location,
        messageCount: foundChats.messageCount,
        project: foundChats.project,
        removed: foundChats.removed,
        sizeBytes: foundChats.sizeBytes,
        source: foundChats.source,
        startedAt: foundChats.startedAt,
        status,
        traceId: foundChats.traceId,
        warnings: foundChats.warnings,
      })
      .from(foundChats);
  type Selected = ReturnType<ReturnType<typeof select>["all"]>[number];

  const present = (row: Selected): FoundChatRow => ({
    chatKey: row.chatKey,
    ...(row.choice ? { choice: row.choice } : {}),
    endedAt: row.endedAt,
    ...(row.failureCode ? { failureCode: row.failureCode } : {}),
    fileModifiedAt: row.fileModifiedAt,
    location: row.location,
    ...(row.messageCount === null ? {} : { messageCount: row.messageCount }),
    ...(row.project === null ? {} : { project: row.project }),
    ...(row.removed ? { removed: row.removed } : {}),
    sizeBytes: row.sizeBytes,
    source: row.source,
    startedAt: row.startedAt,
    status: row.status,
    ...(row.traceId ? { traceId: row.traceId } : {}),
    ...(row.warnings ? { warnings: row.warnings } : {}),
  });

  const leftOutProjects = (): readonly string[] =>
    db
      .select({ word: chosenWords.word })
      .from(chosenWords)
      .where(eq(chosenWords.chatKey, LEFT_OUT))
      .orderBy(asc(chosenWords.word))
      .all()
      .map(({ word }) => word);

  const total = (filter: ChatFilter = {}): number =>
    db.select({ value: count() }).from(foundChats).where(where(filter)).get()?.value ?? 0;

  return {
    addWord: (word: string, chatKey = ""): void => {
      db.insert(chosenWords)
        .values({ chatKey, createdAt: Date.now(), word })
        .onConflictDoNothing()
        .run();
      // What was counted before no longer matches what would be saved.
      db.update(foundChats)
        .set({ checkedAt: null, removed: null, tokenCount: null, tokenCountBasis: null, warnings: null })
        .where(chatKey ? eq(foundChats.chatKey, chatKey) : undefined)
        .run();
    },
    count: total,
    /** Marks chats, leaving alone any that are already saved, being saved, or left out with their project. */
    choose: (filter: ChatFilter, choice: "selected" | "skipped" | null): number => {
      const leftOut = leftOutProjects();
      return db
        .update(foundChats)
        .set({ choice })
        .where(
          and(
            where(filter),
            sql`${status} in ('found', 'checked', 'failed')`,
            ...(choice === "selected" && leftOut.length > 0
              ? [sql`(${foundChats.project} is null or ${foundChats.project} not in ${[...leftOut]})`]
              : [])
          )
        )
        .returning({ chatKey: foundChats.chatKey })
        .all().length;
    },
    get: (chatKey: string): FoundChatRow | undefined => {
      const row = select().where(eq(foundChats.chatKey, chatKey)).get();
      return row ? present(row) : undefined;
    },
    /** When each known chat last changed, so an unchanged one isn't opened again. */
    known: (source: HistorySource): ReadonlyMap<string, { readonly modifiedAt: number; readonly sizeBytes: number }> =>
      new Map(
        db
          .select({
            location: foundChats.location,
            modifiedAt: foundChats.fileModifiedAt,
            sizeBytes: foundChats.sizeBytes,
          })
          .from(foundChats)
          .where(eq(foundChats.source, source))
          .all()
          .map(({ location, ...seen }) => [location, seen])
      ),
    leaveOutProject: (project: string, isLeftOut: boolean): void => {
      db.transaction((tx) => {
        if (!isLeftOut) {
          tx.delete(chosenWords)
            .where(and(eq(chosenWords.chatKey, LEFT_OUT), eq(chosenWords.word, project)))
            .run();
          return;
        }
        tx.insert(chosenWords)
          .values({ chatKey: LEFT_OUT, createdAt: Date.now(), word: project })
          .onConflictDoNothing()
          .run();
        tx.update(foundChats)
          .set({ choice: null })
          .where(and(eq(foundChats.project, project), eq(foundChats.choice, "selected")))
          .run();
        // Chats that are waiting their turn to be saved stop waiting too.
        tx.update(foundChats)
          .set({ saveState: null })
          .where(and(eq(foundChats.project, project), eq(foundChats.saveState, "queued")))
          .run();
      });
    },
    leftOutProjects,
    list: (filter: ChatFilter, limit: number, offset: number): readonly FoundChatRow[] =>
      select()
        .where(where(filter))
        .orderBy(desc(foundChats.endedAt), asc(foundChats.chatKey))
        .limit(limit)
        .offset(offset)
        .all()
        .map(present),
    /** Rows an earlier save left half finished. Their objects can be deleted before trying again. */
    unfinishedImports: (chatKey: string): readonly { readonly ciphertextHash: string | null; readonly traceId: string }[] =>
      db
        .select({ ciphertextHash: traceLifecycle.ciphertextHash, traceId: traceLifecycle.traceId })
        .from(traceLifecycle)
        .where(
          and(
            eq(traceLifecycle.chatKey, chatKey),
            eq(traceLifecycle.provenance, "imported_transcript"),
            inArray(traceLifecycle.state, ["observed", "encrypted", "failed"])
          )
        )
        .all(),
    forgetUnfinishedImport: (traceId: string): void => {
      db.delete(traceLifecycle).where(eq(traceLifecycle.traceId, traceId)).run();
    },
    /** Live recordings from before Traicer kept chat keys, for matching by time instead. */
    recordedWithoutKey: (client: string, from: number, until: number): readonly number[] =>
      db
        .select({ capturedAt: traceLifecycle.capturedAt })
        .from(traceLifecycle)
        .where(
          and(
            isNull(traceLifecycle.chatKey),
            eq(traceLifecycle.client, client),
            sql`${traceLifecycle.capturedAt} >= ${new Date(from).toISOString()}`,
            sql`${traceLifecycle.capturedAt} <= ${new Date(until).toISOString()}`,
            inArray(traceLifecycle.state, ["encrypted", "manifest_pending", "committed"])
          )
        )
        .orderBy(asc(traceLifecycle.capturedAt))
        .limit(10_000)
        .all()
        .map(({ capturedAt }) => Date.parse(capturedAt)),
    /** Ties older live recordings to the chat they came from, so it's never offered again. */
    claimRecordings: (client: string, times: readonly number[], chatKey: string): void => {
      const stamps = times.map((time) => new Date(time).toISOString());
      for (let start = 0; start < stamps.length; start += KEYS_PER_QUERY) {
        db.update(traceLifecycle)
          .set({ chatKey })
          .where(
            and(
              isNull(traceLifecycle.chatKey),
              eq(traceLifecycle.client, client),
              inArray(traceLifecycle.capturedAt, stamps.slice(start, start + KEYS_PER_QUERY))
            )
          )
          .run();
      }
    },
    nextQueued: (limit: number): readonly FoundChatRow[] =>
      select()
        .where(eq(foundChats.saveState, "queued"))
        .orderBy(desc(foundChats.endedAt), asc(foundChats.chatKey))
        .limit(limit)
        .all()
        .map(present),
    /** Local links only. A live exchange can share a chat key but isn't an imported transcript. */
    importedChatKeys: (traceIds: readonly string[]): ReadonlyMap<string, string> =>
      new Map(db
        .select({ chatKey: traceLifecycle.chatKey, traceId: traceLifecycle.traceId })
        .from(traceLifecycle)
        .where(and(
          inArray(traceLifecycle.traceId, [...traceIds]),
          eq(traceLifecycle.provenance, "imported_transcript"),
        ))
        .all()
        .flatMap(({ chatKey, traceId }) => chatKey ? [[traceId, chatKey] as const] : [])
      ),
    /** The project each saved trace came from, for the ones whose chat is still here. */
    projectsOf: (traceIds: readonly string[]): ReadonlyMap<string, string> =>
      new Map(
        db
          .select({ project: foundChats.project, traceId: traceLifecycle.traceId })
          .from(traceLifecycle)
          .innerJoin(foundChats, eq(foundChats.chatKey, traceLifecycle.chatKey))
          .where(inArray(traceLifecycle.traceId, [...traceIds]))
          .all()
          .flatMap(({ project, traceId }) => project ? [[traceId, project] as const] : [])
      ),
    projects: (source?: HistorySource): readonly ProjectSummary[] =>
      db
        .select({
          chats: count(),
          endedAt: max(foundChats.endedAt),
          project: foundChats.project,
          remaining: sql<number>`sum(${canStillSave})`,
          saved: sql<number>`sum(not (${canStillSave}))`,
          selected: sql<number>`sum(coalesce(${foundChats.choice}, '') = 'selected' and ${canStillSave})`,
          sizeBytes: sum(foundChats.sizeBytes).mapWith(Number),
          sources: sql<string>`group_concat(distinct ${foundChats.source})`,
          startedAt: min(foundChats.startedAt),
        })
        .from(foundChats)
        .where(source ? eq(foundChats.source, source) : undefined)
        .groupBy(foundChats.project)
        .orderBy(desc(max(foundChats.endedAt)))
        .all()
        .map((row) => ({
          ...row,
          endedAt: row.endedAt ?? 0,
          sizeBytes: row.sizeBytes ?? 0,
          sources: row.sources.split(",") as HistorySource[],
          startedAt: row.startedAt ?? 0,
        })),
    queueSelected: (): number =>
      db
        .update(foundChats)
        .set({ choice: null, failureCode: null, saveState: "queued" })
        .where(and(eq(foundChats.choice, "selected"), sql`${status} in ('found', 'checked', 'failed')`))
        .returning({ chatKey: foundChats.chatKey })
        .all().length,
    recordCheck: (chatKey: string, check: ChatCheck): void => {
      db.update(foundChats)
        .set({
          checkedAt: Date.now(),
          failureCode: null,
          messageCount: check.messageCount,
          removed: check.removed,
          tokenCount: check.usage?.tokens ?? null,
          tokenCountBasis: check.usage?.basis ?? null,
          warnings: check.warnings,
        })
        .where(eq(foundChats.chatKey, chatKey))
        .run();
    },
    /** Forgets chats whose file has gone. A chat that is queued keeps its place and fails with a reason. */
    removeMissing: (source: HistorySource, scanStartedAt: number): number =>
      db
        .delete(foundChats)
        .where(
          and(eq(foundChats.source, source), lt(foundChats.seenAt, scanStartedAt), isNull(foundChats.saveState))
        )
        .returning({ chatKey: foundChats.chatKey })
        .all().length,
    removeWord: (word: string, chatKey = ""): void => {
      db.delete(chosenWords)
        .where(and(eq(chosenWords.chatKey, chatKey), eq(chosenWords.word, word), ne(chosenWords.chatKey, LEFT_OUT)))
        .run();
      db.update(foundChats)
        .set({ checkedAt: null, removed: null, tokenCount: null, tokenCountBasis: null, warnings: null })
        .where(chatKey ? eq(foundChats.chatKey, chatKey) : undefined)
        .run();
    },
    /** After a restart nothing is really being saved, so those go back in the queue. */
    requeueInterrupted: (): void => {
      db.update(foundChats).set({ saveState: "queued" }).where(eq(foundChats.saveState, "saving")).run();
    },
    retryFailed: (): number =>
      db
        .update(foundChats)
        .set({ failureCode: null, saveState: "queued" })
        .where(eq(foundChats.saveState, "failed"))
        .returning({ chatKey: foundChats.chatKey })
        .all().length,
    setSaveState: (
      chatKey: string,
      saveState: ChatSaveState | null,
      details: { readonly failureCode?: string; readonly traceId?: string } = {}
    ): void => {
      db.update(foundChats)
        .set({
          failureCode: details.failureCode ?? null,
          saveState,
          ...(details.traceId ? { traceId: details.traceId } : {}),
        })
        .where(eq(foundChats.chatKey, chatKey))
        .run();
    },
    /** The rest of the queue goes back to being chosen. */
    stopQueue: (): number =>
      db
        .update(foundChats)
        .set({ choice: "selected", saveState: null })
        .where(eq(foundChats.saveState, "queued"))
        .returning({ chatKey: foundChats.chatKey })
        .all().length,
    /** Records that these files are still there, without opening them. */
    touch: (source: HistorySource, locations: readonly string[], seenAt: number): void => {
      db.transaction((tx) => {
        for (let start = 0; start < locations.length; start += KEYS_PER_QUERY) {
          tx.update(foundChats)
            .set({ seenAt })
            .where(
              and(
                eq(foundChats.source, source),
                inArray(foundChats.location, locations.slice(start, start + KEYS_PER_QUERY))
              )
            )
            .run();
        }
      });
    },
    totals: () => {
      // The status is worked out once for each chat, however many sums use it.
      const [row] = db.all<Record<ChatTotal | "endedAt" | "startedAt", number | null>>(sql`
        with listed as (
          select
            ${foundChats.choice} as choice,
            ${foundChats.checkedAt} is not null as is_checked,
            ${foundChats.endedAt} as ended_at,
            ${foundChats.sizeBytes} as size_bytes,
            ${foundChats.startedAt} as started_at,
            ${foundChats.tokenCount} as token_count,
            ${foundChats.tokenCountBasis} as token_count_basis,
            coalesce(json_array_length(${foundChats.warnings}), 0) > 0 as is_flagged,
            ${status} as status
          from ${foundChats}
        ),
        counted as (
          select *, choice = 'selected' and status not in ('saved', 'recorded') as is_selected,
            is_checked and token_count > 0 as has_usage from listed
        )
        select
          count(*) as chats,
          max(ended_at) as endedAt,
          sum(status = 'failed') as failed,
          sum(is_selected and is_flagged) as flagged,
          sum(status in ('queued', 'saving')) as queued,
          sum(status = 'recorded') as recorded,
          sum(status = 'saved') as saved,
          sum(is_selected) as selected,
          sum(case when is_selected then size_bytes else 0 end) as selectedBytes,
          sum(is_selected and is_checked) as selectedChecked,
          sum(is_selected and has_usage) as countedChats,
          sum(is_selected and has_usage and token_count_basis = 'estimated') as estimatedChats,
          sum(is_selected and token_count is null and status in ('found', 'checked')) as pendingChats,
          total(case when is_selected and has_usage then token_count end) as tokens,
          sum(size_bytes) as sizeBytes,
          sum(choice = 'skipped') as skipped,
          min(started_at) as startedAt
        from counted
      `);
      const total = (name: ChatTotal): number => row?.[name] ?? 0;
      return {
        chats: total("chats"),
        endedAt: row?.endedAt ?? null,
        failed: total("failed"),
        flagged: total("flagged"),
        queued: total("queued"),
        recorded: total("recorded"),
        saved: total("saved"),
        selected: total("selected"),
        selectedBytes: total("selectedBytes"),
        selectedChecked: total("selectedChecked"),
        selectedUsage: {
          chats: total("countedChats"),
          estimatedChats: total("estimatedChats"),
          pendingChats: total("pendingChats"),
          tokens: total("tokens"),
        },
        sizeBytes: total("sizeBytes"),
        skipped: total("skipped"),
        startedAt: row?.startedAt ?? null,
      };
    },
    /** Totals of what checks removed from the chosen chats, by kind. */
    removedFromSelected: (): Readonly<Record<string, number>> =>
      Object.fromEntries(
        db
          .all<{ kind: string; total: number }>(
            sql`select each.key as kind, sum(each.value) as total
              from ${foundChats}, json_each(${foundChats.removed}) as each
              where ${foundChats.choice} = 'selected'
              group by each.key
              order by total desc`
          )
          .map(({ kind, total: amount }) => [kind, amount])
      ),
    sourceCounts: (): Readonly<Partial<Record<HistorySource, number>>> =>
      Object.fromEntries(
        db
          .select({ source: foundChats.source, total: count() })
          .from(foundChats)
          .groupBy(foundChats.source)
          .all()
          .map(({ source, total: amount }) => [source, amount])
      ),
    uncheckedSelected: (limit: number): readonly FoundChatRow[] =>
      select()
        .where(
          and(eq(foundChats.choice, "selected"), isNull(foundChats.tokenCount), sql`${status} in ('found', 'checked')`)
        )
        .orderBy(desc(foundChats.endedAt), asc(foundChats.chatKey))
        .limit(limit)
        .all()
        .map(present),
    upsert: (chats: readonly FoundChat[], seenAt: number): void => {
      if (chats.length === 0) return;
      const hasChanged = sql`(${foundChats.fileModifiedAt} <> excluded.file_modified_at or ${foundChats.sizeBytes} <> excluded.size_bytes)`;
      const unlessChanged = (column: SQLiteColumn) => sql`case when ${hasChanged} then null else ${column} end`;
      // A tool can hold the same chat twice, such as once archived. The last one wins.
      const unique = [...new Map(chats.map((chat) => [chat.chatKey, chat])).values()];
      db.insert(foundChats)
        .values(unique.map(({ project = null, ...chat }) => ({ ...chat, project, seenAt })))
        .onConflictDoUpdate({
          set: {
            checkedAt: unlessChanged(foundChats.checkedAt),
            endedAt: sql`excluded.ended_at`,
            fileModifiedAt: sql`excluded.file_modified_at`,
            location: sql`excluded.location`,
            project: sql`excluded.project`,
            removed: unlessChanged(foundChats.removed),
            seenAt: sql`excluded.seen_at`,
            sizeBytes: sql`excluded.size_bytes`,
            source: sql`excluded.source`,
            startedAt: sql`excluded.started_at`,
            tokenCount: unlessChanged(foundChats.tokenCount),
            tokenCountBasis: unlessChanged(foundChats.tokenCountBasis),
            warnings: unlessChanged(foundChats.warnings),
          },
          target: foundChats.chatKey,
        })
        .run();
    },
    words: (chatKey = ""): readonly string[] =>
      db
        .select({ word: chosenWords.word })
        .from(chosenWords)
        .where(eq(chosenWords.chatKey, chatKey))
        .orderBy(asc(chosenWords.createdAt), asc(chosenWords.word))
        .all()
        .map(({ word }) => word),
  };
};

export type FoundChatStore = ReturnType<typeof createFoundChatStore>;
