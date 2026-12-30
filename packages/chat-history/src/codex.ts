import { stat } from "node:fs/promises";
import { join } from "node:path";

import { addContent, createChatBuilder } from "./chat-builder";
import { chatKeyFor } from "./chat-key";
import {
  asCount,
  asRecord,
  asText,
  asTime,
  type JsonRecord,
  listFolder,
  readEnds,
  readRecords,
  realFolder,
} from "./files";
import { codexFolders, type HistoryPlace, projectFolder } from "./locations";
import { ChatProblem } from "./problem";
import type { HistoryReader, KnownChats, ScanEvent } from "./source";

const ROLLOUT = /^rollout-.*\.jsonl(?:\.zst)?$/;
const MAX_DEPTH = 5;
// Codex adds these to the chat itself; the person didn't type them.
const ADDED_BY_CODEX = /^\s*<(?:environment_context|turn_aborted|user_shell_command|permissions instructions|collaboration_mode|model_switch|subagent_notification)\b/;
const INSTRUCTIONS = /^\s*(?:# AGENTS\.md instructions\b|<user_instructions>|<skills_instructions>|<apps_instructions>|<plugins_instructions>|<personality_spec>|<INSTRUCTIONS>|## Memory\b)/;

async function* rollouts(folder: string, depth = 0): AsyncGenerator<string> {
  for (const entry of await listFolder(folder)) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && depth < MAX_DEPTH) yield* rollouts(path, depth + 1);
    else if (entry.isFile() && ROLLOUT.test(entry.name)) yield path;
  }
}

/** Older versions wrote each item without the wrapper. */
const unwrap = (line: JsonRecord): { readonly item: JsonRecord; readonly kind: unknown } =>
  line.payload === undefined ? { item: line, kind: "response_item" } : { item: asRecord(line.payload), kind: line.type };

const session = (lines: readonly JsonRecord[]): JsonRecord => {
  const meta = lines.find((line) => line.type === "session_meta");
  // Before the wrapper, the first line was the session itself.
  return meta ? asRecord(meta.payload) : lines[0]?.type === undefined ? lines[0] ?? {} : {};
};

const isHelper = (meta: JsonRecord): boolean =>
  asRecord(meta.source).subagent !== undefined || meta.source === "subagent" || meta.thread_source === "subagent";

const typedText = (line: JsonRecord): string | undefined => {
  const { item, kind } = unwrap(line);
  if (kind !== "response_item" || item.type !== "message" || item.role !== "user" || !Array.isArray(item.content)) return undefined;
  return item.content
    .map((part) => asText(asRecord(part).text)?.trim())
    .find((text) => text !== undefined && !ADDED_BY_CODEX.test(text) && !INSTRUCTIONS.test(text));
};

export const createCodexReader = (place: HistoryPlace): HistoryReader => {
  const folders = codexFolders(place);
  const rootOf = (location: string): string => {
    const root = folders.find((folder) => location.startsWith(folder));
    if (!root) throw new ChatProblem("unsafe_file");
    return root;
  };

  // Most files here are helpers' own work, so remember which ones to pass over.
  const passedOver = new Map<string, { readonly modifiedAt: number; readonly reason: "empty" | "helper" }>();

  async function* find(known: KnownChats): AsyncGenerator<ScanEvent> {
    for (const root of folders) {
      if (!await realFolder(root)) continue;
      for await (const location of rollouts(root)) {
        try {
          const seen = known.get(location);
          const skipped = passedOver.get(location);
          if (seen || skipped) {
            const now = await stat(location);
            const modifiedAt = Math.trunc(now.mtimeMs);
            if (modifiedAt === seen?.modifiedAt && now.size === seen.sizeBytes) {
              yield { kind: "same", location };
              continue;
            }
            if (skipped?.modifiedAt === modifiedAt) {
              yield { kind: "ignored", reason: skipped.reason };
              continue;
            }
          }
          const ends = await readEnds(
            root,
            location,
            (lines) => asText(session(lines).id) !== undefined,
            (lines) => isHelper(session(lines))
          );
          const passOver = (reason: "empty" | "helper"): ScanEvent => {
            passedOver.set(location, { modifiedAt: ends.modifiedAt, reason });
            return { kind: "ignored", reason };
          };
          const meta = session(ends.first);
          const id = asText(meta.id);
          if (!id) {
            yield { kind: "ignored", reason: "unreadable" };
            continue;
          }
          if (isHelper(meta)) {
            yield passOver("helper");
            continue;
          }
          const isEmpty = ends.isWholeFile && !ends.first.some((line) => {
            const { item } = unwrap(line);
            return item.type === "message" && item.role === "assistant";
          });
          if (isEmpty) {
            yield passOver("empty");
            continue;
          }
          const folder = asText(meta.cwd);
          const times = [...ends.first, ...ends.last].flatMap((line) => asTime(line.timestamp) ?? []);
          const startedAt = asTime(meta.timestamp) ?? (times.length > 0 ? Math.min(...times) : ends.modifiedAt);
          yield {
            chat: {
              chatKey: chatKeyFor("codex", id),
              endedAt: Math.max(startedAt, ...times),
              fileModifiedAt: ends.modifiedAt,
              location,
              ...(folder ? { project: projectFolder(folder) } : {}),
              sizeBytes: ends.sizeBytes,
              source: "codex",
              startedAt,
            },
            kind: "chat",
          };
        } catch (error) {
          if (!(error instanceof ChatProblem)) throw error;
          yield { kind: "ignored", reason: "unreadable" };
        }
      }
    }
  }

  return {
    find,
    read: async (location) => {
      const builder = createChatBuilder("codex");
      let hasUsageRecords = false;
      const seen = new Set<string>();
      const totals: { readonly input: number; readonly output: number }[] = [];
      for await (const line of readRecords(rootOf(location), location)) {
        const { item, kind } = unwrap(line);
        if (kind === "turn_context") {
          builder.model(item.model, "openai");
          continue;
        }
        if (kind === "token_usage_record") {
          const spent = asRecord(item.usage);
          hasUsageRecords = true;
          builder.usage(asCount(spent.input_tokens), asCount(spent.output_tokens));
          continue;
        }
        if (kind === "event_msg" && item.type === "token_count") {
          const spent = asRecord(asRecord(item.info).last_token_usage);
          totals.push({ input: asCount(spent.input_tokens), output: asCount(spent.output_tokens) });
          continue;
        }
        if (kind !== "response_item") continue;
        const type = asText(item.type) ?? "";
        // Shortening a long chat writes some of its items a second time.
        const itemId = asText(item.id);
        if (itemId && seen.has(itemId)) continue;
        if (itemId) seen.add(itemId);
        const id = asText(item.call_id) ?? asText(item.id);
        if (type === "message") {
          const isPerson = item.role === "user";
          for (const part of Array.isArray(item.content) ? item.content : []) {
            const text = asText(asRecord(part).text);
            if (item.role === "developer" || item.role === "system" || (text !== undefined && INSTRUCTIONS.test(text))) {
              if (text !== undefined) builder.holdBack(text);
              continue;
            }
            if (isPerson && text !== undefined && ADDED_BY_CODEX.test(text)) continue;
            builder.at(asTime(line.timestamp));
            addContent(builder, isPerson ? "user" : "assistant", [part], itemId ?? id);
          }
        } else if (type.endsWith("_call_output")) {
          builder.at(asTime(line.timestamp));
          builder.toolResult(id, item.output);
        } else if (type.endsWith("_call")) {
          builder.at(asTime(line.timestamp));
          const input = item.arguments ?? item.input ?? item.action ?? {};
          builder.toolCall(id, asText(item.name) ?? type.slice(0, -"_call".length), parsed(input));
        }
      }
      if (!hasUsageRecords) for (const { input, output } of totals) builder.usage(input, output);
      const { mtimeMs } = await stat(location);
      return builder.finish({ endedAt: mtimeMs, model: "codex", startedAt: mtimeMs });
    },
    title: async (location) => {
      const { first } = await readEnds(rootOf(location), location, (lines) => lines.some((line) => typedText(line) !== undefined));
      return first.map(typedText).find((text) => text !== undefined);
    },
  };
};

const parsed = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
};
