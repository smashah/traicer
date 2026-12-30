import type { GenAiInputMessage, GenAiMessagePart, ImportedChat } from "@traice/domain";
import { createChatRedactor } from "@traice/privacy-pipeline";

import type { PreviewMessage, Segment } from "./contract";

const MARKER = /(<(?:REDACTED|WITHHELD):([A-Z_]+)(?::\d+)?>)/;
const SHOWN_CHARACTERS = 6_000;

/** Splits redacted text at the markers left where something was removed. */
export const markSegments = (after: string): Segment[] => {
  // split() with two groups gives: text, whole marker, its kind, text, …
  const pieces = after.split(MARKER);
  const segments: Segment[] = [];
  for (let index = 0; index < pieces.length; index += 3) {
    if (pieces[index]) segments.push({ text: pieces[index]! });
    if (pieces[index + 1]) segments.push({ kind: pieces[index + 2]!, text: pieces[index + 1]! });
  }
  return segments;
};

/**
 * Finds, in the original, the parts that were replaced. It walks both texts
 * together: what sits between two pieces that stayed the same is what was taken
 * out. If the two can't be lined up, the original is shown without marks rather
 * than with wrong ones.
 */
export const lineUp = (before: string, after: readonly Segment[]): Segment[] => {
  const segments: Segment[] = [];
  let position = 0;
  let waiting: string | undefined;
  for (const segment of after) {
    if (segment.kind) {
      // Two markers in a row can't be told apart in the original.
      waiting ??= segment.kind;
      continue;
    }
    const found = waiting === undefined
      ? (before.startsWith(segment.text, position) ? position : -1)
      : before.indexOf(segment.text, position);
    if (found < 0) return [{ text: before }];
    if (found > position) segments.push({ ...(waiting ? { kind: waiting } : {}), text: before.slice(position, found) });
    segments.push({ text: segment.text });
    position = found + segment.text.length;
    waiting = undefined;
  }
  if (position < before.length) {
    segments.push({ ...(waiting ? { kind: waiting } : {}), text: before.slice(position) });
  }
  return segments;
};

const shorten = (segments: readonly Segment[], limit: number): { readonly isShortened: boolean; readonly segments: readonly Segment[] } => {
  const kept: Segment[] = [];
  let left = limit;
  for (const segment of segments) {
    if (left <= 0) return { isShortened: true, segments: kept };
    if (segment.text.length > left) {
      kept.push({ ...segment, text: segment.text.slice(0, left) });
      return { isShortened: true, segments: kept };
    }
    kept.push(segment);
    left -= segment.text.length;
  }
  return { isShortened: false, segments: kept };
};

export const readable = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts = value.map((item) =>
      item !== null && typeof item === "object" && "text" in item && typeof item.text === "string" ? item.text : undefined
    );
    if (texts.length > 0 && texts.every((text) => text !== undefined)) return texts.join("\n");
  }
  return JSON.stringify(value, null, 2) ?? "";
};

export const partText = (part: GenAiMessagePart): string => {
  if (part.type === "text") return String(part.content ?? "");
  return readable(part.type === "tool_call" ? part.arguments : part.response);
};

interface Row {
  readonly after: string;
  readonly before: string;
  readonly name?: string;
  readonly removed: Readonly<Record<string, number>>;
  readonly role: PreviewMessage["role"];
}

export interface PreparedPreview {
  readonly heldBack: number;
  readonly model: string;
  /** How many messages lost something. */
  readonly changed: number;
  readonly page: (
    from: number,
    count: number,
    options?: { readonly changedOnly?: boolean; readonly isWhole?: boolean }
  ) => readonly PreviewMessage[];
  readonly picturesLeftOut: number;
  readonly removed: Readonly<Record<string, number>>;
  readonly size: number;
  readonly total: number;
}

const kindsIn = (after: string): Readonly<Record<string, number>> => {
  const kinds: Record<string, number> = {};
  for (const { kind } of markSegments(after)) if (kind) kinds[kind] = (kinds[kind] ?? 0) + 1;
  return kinds;
};

/** Runs the same steps a save does, and keeps both versions in memory to show side by side. */
export const preparePreview = async (
  chat: ImportedChat,
  removeText: readonly string[],
  pause: () => Promise<void> | void
): Promise<PreparedPreview> => {
  const redactor = createChatRedactor(removeText);
  const rows: Row[] = [];
  const changed: number[] = [];
  let size = 0;
  for (const original of chat.messages) {
    const { message } = redactor.redact(original);
    message.parts.forEach((part, index) => {
      const source: GenAiInputMessage["parts"][number] = original.parts[index]!;
      const before = partText(source);
      const after = partText(part);
      size += before.length + after.length;
      if (before !== after) changed.push(rows.length);
      rows.push({
        after,
        before,
        ...(part.type === "tool_call" ? { name: String(part.name) } : {}),
        removed: before === after ? {} : kindsIn(after),
        role: part.type === "tool_call" ? "tool_call" : part.type === "tool_call_response" ? "tool" : message.role === "assistant" ? "assistant" : "user",
      });
    });
    await pause();
  }
  // What was removed from instruction files isn't part of this chat, so it isn't counted here.
  const removed = redactor.counts();
  for (const text of chat.instructions) redactor.holdBack(text);
  const shown = (index: number, isWhole: boolean): PreviewMessage => {
    const row = rows[index]!;
    const marked = markSegments(row.after);
    const limit = isWhole ? Number.MAX_SAFE_INTEGER : SHOWN_CHARACTERS;
    const after = shorten(marked, limit);
    const before = shorten(row.before === row.after ? marked : lineUp(row.before, marked), limit);
    return {
      after: after.segments,
      before: before.segments,
      index,
      isShortened: after.isShortened || before.isShortened,
      ...(row.name ? { name: row.name } : {}),
      removed: row.removed,
      role: row.role,
    };
  };
  return {
    changed: changed.length,
    heldBack: redactor.agentInstructions().length,
    model: chat.model,
    page: (from, count, { changedOnly = false, isWhole = false } = {}) => {
      const indexes = changedOnly
        ? changed.slice(from, from + count)
        : Array.from({ length: Math.max(0, Math.min(count, rows.length - from)) }, (_, offset) => from + offset);
      return indexes.map((index) => shown(index, isWhole));
    },
    picturesLeftOut: chat.picturesLeftOut,
    removed,
    size,
    total: rows.length,
  };
};
