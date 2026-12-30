import type { HistorySource, ImportedChat } from "@traice/domain";

import { createChatBuilder } from "./chat-builder";
import { chatKeyFor } from "./chat-key";
import { asRecord, asText, asTime, type JsonRecord } from "./files";
import { jsonItems } from "./json-items";
import { ChatProblem } from "./problem";
import { createSealedFile, type SealedFile } from "./sealed-file";
import type { ListedChat } from "./source";
import { listZip, unzip } from "./zip";

/** ChatGPT splits a long history into numbered files. */
const CHAT_FILE = /(?:^|\/)conversations(?:-\d{1,5})?\.json$/i;
const EXPORT_PREFIX = "export:";
const READ_BYTES = 256 * 1024;
// A tree of replies this deep would be a file made to cause trouble.
const MAX_TURNS = 200_000;

interface StoredChat {
  readonly file: SealedFile;
  readonly length: number;
  readonly offset: number;
  readonly source: HistorySource;
}

const kindOf = (chat: JsonRecord): "chatgpt" | "claude" | undefined =>
  Array.isArray(chat.chat_messages)
    ? "claude"
    : chat.mapping !== null && typeof chat.mapping === "object" ? "chatgpt" : undefined;

const idOf = (chat: JsonRecord): string | undefined =>
  asText(chat.conversation_id) ?? asText(chat.uuid) ?? asText(chat.id);

/** Follows the replies the person kept, from the last one back to the first. */
const keptTurns = (chat: JsonRecord): readonly JsonRecord[] => {
  const mapping = asRecord(chat.mapping);
  const turns: JsonRecord[] = [];
  const seen = new Set<string>();
  let next = asText(chat.current_node)
    ?? Object.keys(mapping).find((id) => {
      const { children } = asRecord(mapping[id]);
      return !Array.isArray(children) || children.length === 0;
    });
  while (next && !seen.has(next) && turns.length < MAX_TURNS) {
    seen.add(next);
    const node: JsonRecord = asRecord(Object.hasOwn(mapping, next) ? mapping[next] : undefined);
    const message = asRecord(node.message);
    if (Object.keys(message).length > 0) turns.push(message);
    next = asText(node.parent);
  }
  return turns.reverse();
};

const readChatGpt = (chat: JsonRecord): ImportedChat => {
  const builder = createChatBuilder("chatgpt");
  let lastCall = "unknown";
  for (const message of keptTurns(chat)) {
    const author = asRecord(message.author);
    const content = asRecord(message.content);
    const metadata = asRecord(message.metadata);
    const id = asText(message.id);
    const kind = asText(content.content_type) ?? "text";
    // Custom instructions and memories.
    if (kind === "user_editable_context" || kind === "model_editable_context") {
      builder.holdBack(
        [content.user_profile, content.user_instructions, content.model_set_context].map(asText).filter(Boolean).join("\n\n")
      );
      continue;
    }
    if (author.role === "system" || metadata.is_visually_hidden_from_conversation === true) continue;
    if (kind === "thoughts" || kind === "reasoning_recap") continue;
    builder.at(asTime(message.create_time));
    if (author.role === "assistant") builder.model(metadata.model_slug, "openai");
    const recipient = asText(message.recipient);
    const parts: readonly unknown[] = Array.isArray(content.parts)
      ? content.parts
      : [content.text ?? content.result ?? ""];
    if (author.role === "assistant" && recipient && recipient !== "all") {
      lastCall = id ?? "unknown";
      builder.toolCall(id, recipient, parts.filter((part) => typeof part === "string").join("\n"));
      continue;
    }
    if (author.role === "tool") {
      builder.toolResult(
        lastCall,
        parts.map((part) => typeof part === "string" ? part : { type: asRecord(part).content_type }).filter((part) => part !== "")
      );
      continue;
    }
    if (author.role !== "user" && author.role !== "assistant") continue;
    for (const part of parts) {
      if (typeof part === "string") {
        builder.text(author.role, part, id);
        continue;
      }
      const item = asRecord(part);
      if (item.content_type === "audio_transcription") builder.text(author.role, item.text, id);
      else if (Object.keys(item).length > 0) {
        builder.leaveOut(author.role, item.content_type === "image_asset_pointer" ? "picture" : "file", id);
      }
    }
  }
  const endedAt = asTime(chat.update_time) ?? asTime(chat.create_time) ?? Date.now();
  return builder.finish({
    endedAt,
    model: asText(chat.default_model_slug) ?? "chatgpt",
    startedAt: asTime(chat.create_time) ?? endedAt,
  });
};

const readClaude = (chat: JsonRecord): ImportedChat => {
  const builder = createChatBuilder("claude");
  builder.model(chat.model, "anthropic");
  const messages: readonly unknown[] = Array.isArray(chat.chat_messages) ? chat.chat_messages : [];
  let lastCall = "unknown";
  for (const value of messages) {
    const message = asRecord(value);
    const role = message.sender === "human" ? "user" as const : "assistant" as const;
    const id = asText(message.uuid);
    builder.at(asTime(message.created_at));
    const blocks = Array.isArray(message.content) ? message.content.map(asRecord) : [];
    if (blocks.length === 0) builder.text(role, message.text, id);
    for (const block of blocks) {
      if (block.type === "text") builder.text(role, block.text, id);
      else if (block.type === "tool_use") {
        lastCall = asText(block.id) ?? id ?? "unknown";
        builder.toolCall(lastCall, block.name, block.input, id);
      } else if (block.type === "tool_result") {
        builder.toolResult(asText(block.tool_use_id) ?? lastCall, block.content);
      }
    }
    for (const list of [message.attachments, message.files]) {
      if (Array.isArray(list)) for (const _file of list) builder.leaveOut(role, "file", id);
    }
  }
  const endedAt = asTime(chat.updated_at) ?? asTime(chat.created_at) ?? Date.now();
  // Claude's export doesn't say which model answered.
  return builder.finish({
    endedAt,
    model: "claude (version not in the export)",
    startedAt: asTime(chat.created_at) ?? endedAt,
  });
};

export interface AddedExport {
  readonly chats: readonly ListedChat[];
  readonly ignored: number;
}

/**
 * Chats from the ChatGPT and Claude apps, which keep nothing readable on the
 * computer. The person downloads their own data and adds that file here.
 */
export const createExportShelf = (directory: string) => {
  const stored = new Map<string, StoredChat>();
  const files = new Set<SealedFile>();

  const load = async (location: string): Promise<{ readonly chat: JsonRecord; readonly source: HistorySource }> => {
    const found = stored.get(location);
    if (!found) throw new ChatProblem("gone");
    const bytes = await found.file.read(found.offset, found.length);
    return { chat: asRecord(JSON.parse(bytes.toString("utf8"))), source: found.source };
  };

  return {
    /** Takes the file as it arrives, keeps only the chats in it, and drops the rest. */
    add: async (upload: AsyncIterable<Uint8Array>, maximumBytes: number): Promise<AddedExport> => {
      const whole = await createSealedFile(directory);
      const kept = await createSealedFile(directory);
      const chats: ListedChat[] = [];
      const found: [string, StoredChat][] = [];
      let ignored = 0;
      try {
        for await (const chunk of upload) {
          await whole.append(chunk);
          if (whole.size() > maximumBytes) throw new ChatProblem("too_big");
        }
        await whole.finish();
        if (whole.size() < 2) throw new ChatProblem("not_an_export");
        const isZip = (await whole.read(0, 2)).toString("latin1") === "PK";

        const take = async (content: AsyncIterable<Buffer>): Promise<void> => {
          for await (const item of jsonItems(content)) {
            let chat: JsonRecord;
            try {
              chat = asRecord(JSON.parse(item.toString("utf8")));
            } catch {
              throw new ChatProblem("not_an_export");
            }
            const source = kindOf(chat);
            const id = idOf(chat);
            const isEmpty = source === "claude"
              ? (chat.chat_messages as readonly unknown[]).length < 2
              : Object.keys(asRecord(chat.mapping)).length < 3;
            if (!source || !id || isEmpty) {
              ignored += 1;
              continue;
            }
            const chatKey = chatKeyFor(source, id);
            const location = `${EXPORT_PREFIX}${chatKey}`;
            const endedAt = asTime(chat.update_time) ?? asTime(chat.updated_at) ?? asTime(chat.create_time) ?? asTime(chat.created_at) ?? Date.now();
            found.push([location, { file: kept, length: item.length, offset: kept.size(), source }]);
            await kept.append(item);
            chats.push({
              chatKey,
              endedAt,
              fileModifiedAt: endedAt,
              location,
              sizeBytes: item.length,
              source,
              startedAt: asTime(chat.create_time) ?? asTime(chat.created_at) ?? endedAt,
            });
          }
        };

        if (isZip) {
          const entries = (await listZip(whole)).filter(({ name }) => CHAT_FILE.test(name));
          if (entries.length === 0) throw new ChatProblem("not_an_export");
          for (const entry of entries) await take(unzip(whole, entry));
        } else {
          await take((async function* () {
            for (let offset = 0; offset < whole.size(); offset += READ_BYTES) {
              yield await whole.read(offset, Math.min(READ_BYTES, whole.size() - offset));
            }
          })());
        }
        if (chats.length === 0) throw new ChatProblem("not_an_export");
        await kept.finish();
        files.add(kept);
        for (const [location, chat] of found) stored.set(location, chat);
        return { chats, ignored };
      } catch (error) {
        await kept.discard();
        throw error;
      } finally {
        await whole.discard();
      }
    },
    /** Removes every working copy. Their keys were only in memory, so they are gone for good. */
    clear: async (): Promise<void> => {
      stored.clear();
      await Promise.all([...files].map((file) => file.discard()));
      files.clear();
    },
    has: (location: string): boolean => stored.has(location),
    read: async (location: string): Promise<ImportedChat> => {
      const { chat, source } = await load(location);
      return source === "claude" ? readClaude(chat) : readChatGpt(chat);
    },
    title: async (location: string): Promise<string | undefined> => {
      const { chat } = await load(location);
      return asText(chat.title) ?? asText(chat.name);
    },
  };
};

export type ExportShelf = ReturnType<typeof createExportShelf>;
export const isExportLocation = (location: string): boolean => location.startsWith(EXPORT_PREFIX);
