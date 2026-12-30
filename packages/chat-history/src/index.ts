import type { HistorySource } from "@traice/domain";

import { createClaudeCodeReader } from "./claude-code";
import { createCodexReader } from "./codex";
import { type HistoryPlace, thisComputer } from "./locations";
import { createOpenCodeReader } from "./opencode";
import type { HistoryReader } from "./source";

export { chatKeyFor, liveSessionId } from "./chat-key";
export { type AddedExport, createExportShelf, type ExportShelf, isExportLocation } from "./exports";
export { createPause } from "./files";
export { type HistoryPlace, thisComputer } from "./locations";
export { ChatProblem, type ChatProblemCode } from "./problem";
export type { HistoryReader, KnownChats, ListedChat, ScanEvent } from "./source";
export { findWarnings, MANY_REMOVALS, type ChatWarning } from "./warnings";

/** The tools whose chats Traicer can find by itself. */
export const FOLDER_SOURCES = ["claude-code", "codex", "opencode"] as const satisfies readonly HistorySource[];
export type FolderSource = (typeof FOLDER_SOURCES)[number];

export const createHistoryReaders = (
  place: HistoryPlace = thisComputer()
): Readonly<Record<FolderSource, HistoryReader>> => ({
  "claude-code": createClaudeCodeReader(place),
  codex: createCodexReader(place),
  opencode: createOpenCodeReader(place),
});
