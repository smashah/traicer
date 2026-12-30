import type { HistorySource, ImportedChat } from "@traice/domain";

/** Enough to list a chat. The chat itself stays where it is. */
export interface ListedChat {
  readonly chatKey: string;
  readonly endedAt: number;
  readonly fileModifiedAt: number;
  readonly location: string;
  readonly project?: string;
  readonly sizeBytes: number;
  readonly source: HistorySource;
  readonly startedAt: number;
}

export type KnownChats = ReadonlyMap<string, { readonly modifiedAt: number; readonly sizeBytes: number }>;

export type ScanEvent =
  /** New, or changed since the last look. */
  | { readonly chat: ListedChat; readonly kind: "chat" }
  /** Still there and unchanged. */
  | { readonly kind: "same"; readonly location: string }
  /** Work a tool's helpers did, empty chats, and files that can't be read. */
  | { readonly kind: "ignored"; readonly reason: "empty" | "helper" | "unreadable" };

export interface HistoryReader {
  readonly find: (known: KnownChats) => AsyncGenerator<ScanEvent>;
  readonly read: (location: string) => Promise<ImportedChat>;
  /** The first thing the person typed, read when a list shows it and never stored. */
  readonly title: (location: string) => Promise<string | undefined>;
}
