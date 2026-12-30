import type {
  GenAiInputMessage,
  GenAiMessagePart,
  HistorySource,
  ImportedChat,
  TraceProvider,
} from "@traice/domain";

import { asRecord, asText } from "./files";
import { ChatProblem } from "./problem";

// A saved trace can be 64 MB once encrypted, so stop well before that.
const MAX_CHAT_CHARACTERS = 40 * 1024 * 1024;
const CHARACTERS_PER_TOKEN = 4;

export const LEFT_OUT_PICTURE = "<LEFT_OUT:PICTURE>";
export const LEFT_OUT_FILE = "<LEFT_OUT:FILE>";

type Role = GenAiInputMessage["role"];

/** Models are bought from many companies; Traice's own records name two. */
export const providerFor = (company: string | undefined, model: string): TraceProvider => {
  const name = model.toLowerCase();
  if (name.includes("claude")) return "anthropic";
  if (/(?:^|\/)(?:gpt|chatgpt|codex|o[1-9])(?:[-.\d]|$)/.test(name)) return "openai";
  return company === "anthropic" || company === "openai" ? company : "other";
};

/**
 * Collects a chat's messages. Pictures and files are left out here: secrets in
 * them can't be found, so they're never part of what is saved.
 */
export const createChatBuilder = (source: HistorySource) => {
  const messages: { parts: GenAiMessagePart[]; role: Role }[] = [];
  const instructions = new Set<string>();
  const models = new Map<string, number>();
  let company: string | undefined;
  let characters = 0;
  let picturesLeftOut = 0;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  let group: string | undefined;
  let outputTokens = 0;
  let largestInput = 0;
  let now: number | undefined;
  const answeredAt = new Set<number>();

  const spend = (amount: number): void => {
    characters += amount;
    if (characters > MAX_CHAT_CHARACTERS) throw new ChatProblem("too_big");
  };
  const measure = (value: unknown): number =>
    typeof value === "string" ? value.length : (JSON.stringify(value) ?? "").length;

  /** Swaps pictures and files, wherever a tool put them, for a short marker. */
  const withoutPictures = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!/^data:[\w.+/-]+;base64,/.test(value)) return value;
      picturesLeftOut += 1;
      return LEFT_OUT_PICTURE;
    }
    if (Array.isArray(value)) return value.map(withoutPictures);
    if (value === null || typeof value !== "object") return value;
    const { type } = value as { readonly type?: unknown };
    if (type === "image" || type === "input_image" || type === "image_url" || type === "image_asset_pointer") {
      picturesLeftOut += 1;
      return LEFT_OUT_PICTURE;
    }
    if (type === "document" || type === "input_file" || type === "input_audio" || type === "audio") {
      picturesLeftOut += 1;
      return LEFT_OUT_FILE;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutPictures(item)]));
  };

  /** Parts with the same group belong to one message, even when the tool wrote them on separate lines. */
  const add = (role: Role, part: GenAiMessagePart, messageGroup?: string): void => {
    const last = messages.at(-1);
    if (last && last.role === role && messageGroup !== undefined && messageGroup === group) {
      last.parts.push(part);
    } else {
      messages.push({ parts: [part], role });
    }
    group = messageGroup;
    if (role === "assistant" && now !== undefined) answeredAt.add(now);
  };

  return {
    at: (time: number | undefined): void => {
      if (time === undefined) return;
      now = time;
      startedAt = startedAt === undefined ? time : Math.min(startedAt, time);
      endedAt = endedAt === undefined ? time : Math.max(endedAt, time);
    },
    holdBack: (text: string): void => {
      if (text.trim() === "") return;
      spend(text.length);
      instructions.add(text);
    },
    leaveOut: (role: Role, kind: "file" | "picture", messageGroup?: string): void => {
      picturesLeftOut += 1;
      add(role, { content: kind === "file" ? LEFT_OUT_FILE : LEFT_OUT_PICTURE, type: "text" }, messageGroup);
    },
    model: (name: unknown, from?: unknown): void => {
      const model = asText(name);
      if (!model || model.startsWith("<")) return;
      models.set(model, (models.get(model) ?? 0) + 1);
      company = asText(from) ?? company;
    },
    text: (role: Role, content: unknown, messageGroup?: string): void => {
      const text = asText(content);
      if (text === undefined || text.trim() === "") return;
      spend(text.length);
      add(role, { content: text, type: "text" }, messageGroup);
    },
    toolCall: (id: unknown, name: unknown, input: unknown, messageGroup?: string): void => {
      const value = withoutPictures(input ?? {});
      spend(measure(value));
      add("assistant", {
        arguments: value,
        id: asText(id) ?? "unknown",
        name: asText(name) ?? "tool",
        type: "tool_call",
      }, messageGroup);
    },
    toolResult: (id: unknown, output: unknown, messageGroup?: string): void => {
      const value = withoutPictures(output ?? "");
      spend(measure(value));
      add("tool", { id: asText(id) ?? "unknown", response: value, type: "tool_call_response" }, messageGroup);
    },
    /**
     * One model call. A tool sends the whole chat again with each call, so adding
     * the inputs up would count the same words many times. The largest one is the
     * closest to what the chat really holds.
     */
    usage: (input: number, output: number): void => {
      largestInput = Math.max(largestInput, input);
      outputTokens += output;
    },
    finish: (fallback: { readonly endedAt: number; readonly model: string; readonly startedAt: number }): ImportedChat => {
      if (!messages.some(({ role }) => role === "user") || !messages.some(({ role }) => role === "assistant")) {
        throw new ChatProblem("empty");
      }
      const model = [...models].sort((left, right) => right[1] - left[1])[0]?.[0] ?? fallback.model;
      const isReported = outputTokens > 0;
      const written = { input: 0, output: 0 };
      if (!isReported) {
        for (const { parts, role } of messages) {
          const size = parts.reduce((sum, part) => sum + measure(part), 0);
          written[role === "assistant" ? "output" : "input"] += size;
        }
      }
      return {
        answeredAt: [...answeredAt],
        endedAt: new Date(endedAt ?? fallback.endedAt).toISOString(),
        instructions: [...instructions],
        messages,
        model: model.slice(0, 120),
        picturesLeftOut,
        provider: providerFor(company, model),
        source,
        startedAt: new Date(startedAt ?? fallback.startedAt).toISOString(),
        tokenCountBasis: isReported ? "reported" : "estimated",
        traceId: crypto.randomUUID(),
        usage: isReported
          ? { inputTokens: Math.max(0, largestInput), outputTokens }
          : {
              inputTokens: Math.ceil(written.input / CHARACTERS_PER_TOKEN),
              outputTokens: Math.ceil(written.output / CHARACTERS_PER_TOKEN),
            },
      };
    },
  };
};

export type ChatBuilder = ReturnType<typeof createChatBuilder>;

/** Adds the content of one message, in the shape both Anthropic and OpenAI use. */
export const addContent = (
  builder: ChatBuilder,
  role: Role,
  content: unknown,
  messageGroup?: string
): void => {
  if (typeof content === "string") {
    builder.text(role, content, messageGroup);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const item of content) {
    const block = asRecord(item);
    switch (block.type) {
      case "text":
      case "input_text":
      case "output_text":
        builder.text(role, block.text, messageGroup);
        break;
      case "tool_use":
        builder.toolCall(block.id, block.name, block.input, messageGroup);
        break;
      case "tool_result":
        builder.toolResult(block.tool_use_id, block.content, messageGroup);
        break;
      case "image":
      case "input_image":
        builder.leaveOut(role, "picture", messageGroup);
        break;
      case "document":
      case "input_file":
        builder.leaveOut(role, "file", messageGroup);
        break;
      default:
        // Thinking is private to the model and encrypted by most providers.
        break;
    }
  }
};
