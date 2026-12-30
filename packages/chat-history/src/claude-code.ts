import { basename, join } from "node:path";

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
import { type HistoryPlace, claudeCodeFolders, projectFolder } from "./locations";
import { ChatProblem } from "./problem";
import type { HistoryReader, KnownChats, ScanEvent } from "./source";
import { stat } from "node:fs/promises";

const SESSION_FILE = /^[0-9a-f]{8}-[0-9a-f-]{27}\.jsonl$/i;

// The person's own files, notes and tool lists. Claude Code writes them beside
// the chat; a live recording holds them back too.
const INSTRUCTION_KINDS = new Set([
  "agent_listing_delta",
  "dynamic_skill",
  "instructions",
  "invoked_skills",
  "mcp_instructions_delta",
  "nested_memory",
  "output_style",
  "relevant_memories",
  "skill_listing",
]);
const SKILL_FILE = /^\s*Base directory for this skill:/;

/** Copies of whole requests make up most of a long file, and repeat the chat. */
const isRequestCopy = (line: Buffer): boolean => {
  const start = line.subarray(0, 400).toString("latin1");
  return start.includes('"type":"api-request') || start.includes('"type":"file-history-snapshot"');
};

const isMessage = (line: JsonRecord): boolean => line.type === "user" || line.type === "assistant";

const typedText = (line: JsonRecord): string | undefined => {
  if (line.type !== "user" || line.isMeta === true || line.isSidechain === true) return undefined;
  const { content } = asRecord(line.message);
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map(asRecord).find((block) => block.type === "text")?.text
      : undefined;
  const cleaned = asText(text)?.replace(/<(system-reminder|command-[a-z]+|local-command-[a-z]+)>[\s\S]*?<\/\1>/g, "").trim();
  return cleaned ? cleaned : undefined;
};

export const createClaudeCodeReader = (place: HistoryPlace): HistoryReader => {
  const folders = claudeCodeFolders(place);
  const rootOf = (location: string): string => {
    const root = folders.find((folder) => location.startsWith(folder));
    if (!root) throw new ChatProblem("unsafe_file");
    return root;
  };

  async function* find(known: KnownChats): AsyncGenerator<ScanEvent> {
    for (const root of folders) {
      if (!await realFolder(root)) continue;
      for (const project of await listFolder(root)) {
        if (!project.isDirectory()) continue;
        for (const file of await listFolder(join(root, project.name))) {
          if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
          if (!SESSION_FILE.test(file.name)) {
            yield { kind: "ignored", reason: "helper" };
            continue;
          }
          const location = join(root, project.name, file.name);
          try {
            const seen = known.get(location);
            if (seen) {
              const now = await stat(location);
              if (Math.trunc(now.mtimeMs) === seen.modifiedAt && now.size === seen.sizeBytes) {
                yield { kind: "same", location };
                continue;
              }
            }
            const ends = await readEnds(root, location, (lines) =>
              lines.some(isMessage) && lines.some((line) => asText(line.cwd) !== undefined)
            );
            const message = ends.first.find(isMessage);
            if (!message && ends.isWholeFile) {
              yield { kind: "ignored", reason: "empty" };
              continue;
            }
            if (message?.isSidechain === true) {
              yield { kind: "ignored", reason: "helper" };
              continue;
            }
            const folder = asText(ends.first.find((line) => asText(line.cwd))?.cwd);
            const times = [...ends.first, ...ends.last].flatMap((line) => asTime(line.timestamp) ?? []);
            yield {
              chat: {
                chatKey: chatKeyFor("claude-code", basename(file.name, ".jsonl")),
                endedAt: times.length > 0 ? Math.max(...times) : ends.modifiedAt,
                fileModifiedAt: ends.modifiedAt,
                location,
                ...(folder ? { project: projectFolder(folder) } : {}),
                sizeBytes: ends.sizeBytes,
                source: "claude-code",
                startedAt: times.length > 0 ? Math.min(...times) : ends.modifiedAt,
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
  }

  return {
    find,
    read: async (location) => {
      const builder = createChatBuilder("claude-code");
      const seen = new Set<string>();
      const usage = new Map<string, { readonly input: number; readonly output: number }>();
      for await (const line of readRecords(rootOf(location), location, isRequestCopy)) {
        // Going back to an earlier point writes some lines again.
        const id = asText(line.uuid);
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        if (line.isSidechain === true) continue;
        if (line.type === "attachment") {
          const attachment = asRecord(line.attachment);
          if (attachment.type === "queued_command") {
            // Typed while the agent was busy, so it's part of the chat.
            addContent(builder, "user", attachment.prompt);
          } else if (typeof attachment.type === "string" && INSTRUCTION_KINDS.has(attachment.type)) {
            builder.holdBack(asText(line.rendered) ?? asText(attachment.content) ?? JSON.stringify(attachment));
          }
          continue;
        }
        if (!isMessage(line)) continue;
        builder.at(asTime(line.timestamp));
        const message = asRecord(line.message);
        if (line.type === "assistant") {
          const messageId = asText(message.id);
          builder.model(message.model, "anthropic");
          addContent(builder, "assistant", message.content, messageId);
          const spent = asRecord(message.usage);
          // The same totals are repeated on every line of one reply.
          usage.set(messageId ?? id ?? String(usage.size), {
            input: asCount(spent.input_tokens) + asCount(spent.cache_read_input_tokens) + asCount(spent.cache_creation_input_tokens),
            output: asCount(spent.output_tokens),
          });
          continue;
        }
        const parts = typeof message.content === "string"
          ? [{ text: message.content, type: "text" }]
          : Array.isArray(message.content) ? message.content.map(asRecord) : [];
        for (const part of parts) {
          const text = asText(asRecord(part).text);
          if (text && line.isMeta === true && SKILL_FILE.test(text)) builder.holdBack(text);
          else addContent(builder, "user", [part], id);
        }
      }
      for (const { input, output } of usage.values()) builder.usage(input, output);
      const { mtimeMs } = await stat(location);
      return builder.finish({ endedAt: mtimeMs, model: "claude", startedAt: mtimeMs });
    },
    title: async (location) => {
      const { first } = await readEnds(rootOf(location), location, (lines) => lines.some((line) => typedText(line) !== undefined));
      return first.map(typedText).find((text) => text !== undefined);
    },
  };
};
