import {
  type AddedExport,
  ChatProblem,
  createExportShelf,
  createHistoryReaders,
  createPause,
  findWarnings,
  FOLDER_SOURCES,
  type FolderSource,
  type HistoryPlace,
  isExportLocation,
  type ListedChat as ScannedChat,
} from "@traice/chat-history";
import type { ImportedChat } from "@traice/domain";
import { createChatRedactor } from "@traice/privacy-pipeline";
import type { FoundChatRow, openOperationalState } from "@traice/state-sqlite";

import type { CheckStatus, ListedChat, ScanStatus } from "./contract";
import { type PreparedPreview, preparePreview } from "./preview";

export type OperationalState = ReturnType<typeof openOperationalState>;

const BATCH = 200;
const CHECK_GROUP = 40;
const TITLE_CHARACTERS = 140;
const REMEMBERED_TITLES = 2_000;
const TITLE_READS_AT_ONCE = 8;
const PREVIEW_MINUTES = 5;
const PREVIEWS_KEPT = 3;
const LARGEST_KEPT_PREVIEW = 80_000_000;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
// A live recording is stamped just after the tool writes the same answer down.
const MATCH_WITHIN_MS = 5_000;
const MATCHES_NEEDED = 2;

const oneLine = (value: string): string => {
  const line = value.replaceAll(/\s+/g, " ").trim();
  return line.length > TITLE_CHARACTERS ? `${line.slice(0, TITLE_CHARACTERS).trimEnd()}…` : line;
};

export const createChatLibrary = (options: {
  readonly place?: HistoryPlace;
  readonly shelfDirectory: string;
  readonly state: OperationalState;
}) => {
  const { state } = options;
  const { chats } = state;
  const readers = createHistoryReaders(options.place);
  const shelf = createExportShelf(options.shelfDirectory);
  const titles = new Map<string, string | null>();
  const previews = new Map<string, { readonly preview: PreparedPreview; usedAt: number }>();

  let scan: ScanStatus = { empty: 0, found: 0, helpers: 0, isRunning: false, unreadable: 0 };
  let scanning: Promise<void> | undefined;
  let check: CheckStatus = { done: 0, empty: 0, state: "idle", total: 0 };
  let checking: Promise<void> | undefined;

  const store = (batch: readonly ScannedChat[], seenAt: number): void => chats.upsert(batch, seenAt);

  const scanFolder = async (source: FolderSource, startedAt: number): Promise<void> => {
    const batch: ScannedChat[] = [];
    const unchanged: string[] = [];
    const flush = () => {
      store(batch.splice(0), startedAt);
      chats.touch(source, unchanged.splice(0), startedAt);
    };
    for await (const event of readers[source].find(chats.known(source))) {
      if (event.kind === "chat") {
        batch.push(event.chat);
        scan = { ...scan, found: scan.found + 1 };
      } else if (event.kind === "same") {
        unchanged.push(event.location);
        scan = { ...scan, found: scan.found + 1 };
      } else {
        const count = event.reason === "helper" ? "helpers" : event.reason;
        scan = { ...scan, [count]: scan[count] + 1 };
      }
      if (batch.length >= BATCH || unchanged.length >= BATCH * 10) flush();
    }
    flush();
    chats.removeMissing(source, startedAt);
  };

  const readChat = async (row: Pick<FoundChatRow, "location" | "source">): Promise<ImportedChat> => {
    if (isExportLocation(row.location)) return shelf.read(row.location);
    const reader = readers[row.source as FolderSource];
    if (!reader) throw new ChatProblem("gone");
    return reader.read(row.location);
  };

  const wordsFor = (chatKey: string): readonly string[] => [...chats.words(), ...chats.words(chatKey)];

  /**
   * Recordings made before Traicer kept a code for each chat are matched by when
   * the answers arrived. One match could be chance when two chats ran at once.
   */
  const matchOlderRecordings = (row: FoundChatRow, chat: ImportedChat): boolean => {
    const answers = [...(chat.answeredAt ?? [])].sort((left, right) => left - right);
    const [first, last] = [answers[0], answers.at(-1)];
    if (first === undefined || last === undefined) return false;
    const recordings = chats.recordedWithoutKey(row.source, first - MATCH_WITHIN_MS, last + MATCH_WITHIN_MS);
    if (recordings.length === 0) return false;
    let next = 0;
    const matched = recordings.filter((time) => {
      while (next < answers.length && answers[next]! < time - MATCH_WITHIN_MS) next += 1;
      return next < answers.length && Math.abs(answers[next]! - time) <= MATCH_WITHIN_MS;
    });
    if (matched.length < Math.min(MATCHES_NEEDED, answers.length)) return false;
    chats.claimRecordings(row.source, matched, row.chatKey);
    return true;
  };

  const checkOne = async (row: FoundChatRow, pause: () => Promise<void> | void): Promise<void> => {
    try {
      const chat = await readChat(row);
      if (!matchOlderRecordings(row, chat)) {
        const redactor = createChatRedactor(wordsFor(row.chatKey));
        for (const message of chat.messages) {
          redactor.redact(message);
          await pause();
        }
        const removed = redactor.counts();
        for (const text of chat.instructions) redactor.holdBack(text);
        const heldBack = redactor.agentInstructions().length;
        const tokens = chat.usage.inputTokens + chat.usage.outputTokens;
        chats.recordCheck(row.chatKey, {
          messageCount: chat.messages.length,
          removed: { ...removed, ...(heldBack > 0 ? { AGENT_INSTRUCTIONS: heldBack } : {}) },
          usage: { basis: chat.tokenCountBasis, tokens: Number.isSafeInteger(tokens) ? tokens : 0 },
          warnings: await findWarnings(chat, removed, pause),
        });
      }
    } catch (error) {
      const code = error instanceof ChatProblem ? error.code : "unreadable";
      if (code === "empty") check = { ...check, empty: check.empty + 1 };
      chats.choose({ chatKeys: [row.chatKey] }, "skipped");
      chats.setSaveState(row.chatKey, null, { failureCode: code });
    }
    check = { ...check, done: check.done + 1 };
  };

  const runCheck = async (): Promise<void> => {
    // One for the whole run: most chats are too short to reach a pause of their own.
    const pause = createPause();
    while (check.state === "running") {
      // Asked for in groups, because looking through thousands of chats for each next one is slow.
      const group = chats.uncheckedSelected(CHECK_GROUP);
      if (group.length === 0) break;
      const { selectedUsage } = chats.totals();
      // More can be chosen while this runs.
      check = { ...check, total: check.done + selectedUsage.pendingChats };
      for (const row of group) {
        if (check.state !== "running") return;
        await checkOne(row, pause);
        await pause();
      }
    }
    if (check.state === "running") check = { ...check, state: "idle" };
  };

  const startCheck = (): void => {
    if (check.state === "running") return;
    const { selectedUsage } = chats.totals();
    check = { done: 0, empty: 0, state: "running", total: selectedUsage.pendingChats };
    checking = runCheck().catch(() => {
      check = { ...check, state: "idle" };
    });
  };

  const title = async (row: FoundChatRow): Promise<string | undefined> => {
    const known = titles.get(row.chatKey);
    if (known !== undefined) return known ?? undefined;
    const found = await (isExportLocation(row.location)
      ? shelf.title(row.location)
      : readers[row.source as FolderSource]?.title(row.location) ?? Promise.resolve(undefined)
    ).catch(() => undefined);
    const shown = found ? oneLine(found) : undefined;
    if (titles.size >= REMEMBERED_TITLES) titles.delete(titles.keys().next().value!);
    titles.set(row.chatKey, shown ?? null);
    return shown;
  };

  const present = async (row: FoundChatRow): Promise<ListedChat> => {
    const { fileModifiedAt: _modified, location: _location, ...shown } = row;
    const name = await title(row);
    return { ...shown, ...(name ? { title: name } : {}) };
  };

  return {
    /** Lets go of private text that nobody has looked at for a while. */
    tidy: (): void => {
      const cutoff = Date.now() - PREVIEW_MINUTES * 60_000;
      for (const [key, { usedAt }] of previews) if (usedAt < cutoff) previews.delete(key);
    },
    addFile: async (upload: AsyncIterable<Uint8Array>): Promise<AddedExport> => {
      const added = await shelf.add(upload, MAX_UPLOAD_BYTES);
      // Large exports can exceed SQLite's parameter limit in a single insert.
      const seenAt = Date.now();
      for (let start = 0; start < added.chats.length; start += BATCH) {
        store(added.chats.slice(start, start + BATCH), seenAt);
      }
      return added;
    },
    changeWords: (change: "add" | "remove", word: string, chatKey?: string): void => {
      const hadResults = chats.totals().selectedChecked > 0;
      if (change === "add") chats.addWord(word, chatKey);
      else chats.removeWord(word, chatKey);
      previews.clear();
      // The results on screen no longer match what would be saved, so work them out again.
      if (hadResults) startCheck();
    },
    checkStatus: (): CheckStatus => check,
    close: async (): Promise<void> => {
      check = { ...check, state: "idle" };
      await checking;
      await scanning;
      previews.clear();
      titles.clear();
      await shelf.clear();
    },
    list: async (filter: Parameters<typeof chats.list>[0], limit: number, offset: number) => {
      const rows = chats.list(filter, limit, offset);
      const shown: ListedChat[] = [];
      for (let start = 0; start < rows.length; start += TITLE_READS_AT_ONCE) {
        shown.push(...await Promise.all(rows.slice(start, start + TITLE_READS_AT_ONCE).map(present)));
      }
      return { chats: shown, total: chats.count(filter) };
    },
    matchOlderRecordings,
    present,
    preview: async (row: FoundChatRow): Promise<PreparedPreview> => {
      const key = `${row.chatKey}:${row.fileModifiedAt}`;
      const kept = previews.get(key);
      if (kept) {
        kept.usedAt = Date.now();
        return kept.preview;
      }
      const chat = await readChat(row);
      const preview = await preparePreview(chat, wordsFor(row.chatKey), createPause());
      if (preview.size <= LARGEST_KEPT_PREVIEW) {
        while (previews.size >= PREVIEWS_KEPT) previews.delete(previews.keys().next().value!);
        previews.set(key, { preview, usedAt: Date.now() });
      }
      return preview;
    },
    read: readChat,
    scan: (): Promise<void> => {
      scanning ??= (async () => {
        const startedAt = Date.now();
        scan = { empty: 0, found: 0, helpers: 0, isRunning: true, unreadable: 0 };
        try {
          await Promise.all(FOLDER_SOURCES.map((source) => scanFolder(source, startedAt)));
        } finally {
          scan = { ...scan, finishedAt: Date.now(), isRunning: false };
          scanning = undefined;
        }
      })();
      return scanning;
    },
    scanStatus: (): ScanStatus => scan,
    startCheck,
    stopCheck: (): void => {
      if (check.state === "running") check = { ...check, state: "paused" };
    },
    wordsFor,
  };
};

export type ChatLibrary = ReturnType<typeof createChatLibrary>;
