import {
  CANONICAL_TRACE_SCHEMA,
  DETECTOR_VERSION,
  IMPORTED_TRACE_SCHEMA,
  OTEL_GENAI_SEMCONV_COMMIT,
  OTEL_GENAI_PIPELINE_VERSION,
  OTEL_GENAI_SCHEMA_URL,
  type CanonicalTrace,
  type CapturePolicyV1,
  type GenAiInputMessage,
  type GenAiMessagePart,
  type GenAiOutputMessage,
  type GenAiSpanAttributes,
  type GenAiToolDefinition,
  type HistorySource,
  type ImportedChat,
  type ObservedProviderExchange,
  type RedactionReport,
} from "@traice/domain";

import { createInstructionSplitter, splitAgentInstructions } from "./agent-instructions";

const encoder = new TextEncoder();

const forbiddenHeaderNames = new Set([
  "authorization",
  "chatgpt-account-id",
  "cookie",
  "openai-organization",
  "openai-project",
  "proxy-authorization",
  "set-cookie",
  "x-api-key",
]);

const forbiddenKeyPattern =
  /(^|_)(api_?key|authorization|cookie|credential|password|private_?key|secret|session|token)($|_)/i;

// accessToken and secretAccessKey are as sensitive as access_token.
const isForbiddenKey = (key: string): boolean =>
  forbiddenKeyPattern.test(key) ||
  forbiddenKeyPattern.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll("-", "_"));

// Identifiers the client adds for its provider: install, account and thread IDs,
// and (from Codex) the repository remote. None of it is part of the conversation.
const clientIdentifierKeys = new Set([
  "client_metadata",
  "prompt_cache_key",
  "safety_identifier",
]);

interface Detector {
  readonly category: string;
  readonly pattern: RegExp;
  // Keeps the text around the secret, so the trace still reads correctly.
  readonly replace?: (match: readonly string[], marker: string) => string;
}

const around = (match: readonly string[], marker: string): string =>
  `${match[1] ?? ""}${marker}${match[3] ?? ""}`;

// A name that ends in a sensitive word, such as DB_PASSWORD, stripe_secret or apiKey.
const sensitiveName =
  "[A-Za-z0-9_-]{0,64}(?:api[_-]?key|access[_-]?key|private[_-]?key|secret(?:[_-]?key)?|passwd|password|passphrase|credentials?|token)";

const detectors: readonly Detector[] = [
  { category: "PRIVATE_KEY", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { category: "OPENAI_KEY", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { category: "AWS_KEY", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { category: "GITHUB_TOKEN", pattern: /\b(?:gh[oprsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { category: "GITLAB_TOKEN", pattern: /\bglpat-[A-Za-z0-9_-]{16,}/g },
  { category: "SLACK_TOKEN", pattern: /\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g },
  { category: "STRIPE_KEY", pattern: /\b(?:(?:sk|rk)_(?:live|test)|whsec)_[A-Za-z0-9]{16,}/g },
  { category: "GOOGLE_KEY", pattern: /\bAIza[A-Za-z0-9_-]{30,}|\bya29\.[A-Za-z0-9_-]{20,}|\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { category: "NPM_TOKEN", pattern: /\bnpm_[A-Za-z0-9]{30,}/g },
  { category: "PYPI_TOKEN", pattern: /\bpypi-[A-Za-z0-9_-]{30,}/g },
  { category: "HUGGINGFACE_TOKEN", pattern: /\bhf_[A-Za-z0-9]{30,}/g },
  { category: "SENDGRID_KEY", pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { category: "JWT", pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g },
  { category: "DATABASE_URL", pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s"']+/g },
  {
    // Any other URL with a password in it: scheme://user:password@host
    category: "URL_PASSWORD",
    pattern: /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'<>]{0,128}:)([^\s@/"'<>]{1,256})(@)/gi,
    replace: around,
  },
  {
    category: "AUTHORIZATION",
    pattern: /(\bBearer\s+|\bAuthorization\\*["']?\s*[:=]\s*\\*["']?(?:Basic|Token)\s+)([A-Za-z0-9._~+/-]{16,}=*)/gi,
    replace: around,
  },
  {
    // "password": "value", apiKey = 'value', including escaped JSON inside a string.
    category: "SECRET_VALUE",
    pattern: new RegExp(
      `(\\b${sensitiveName}\\\\*["'\`]?\\s*[:=]\\s*\\\\*["'\`])(?!<REDACTED:)([^"'\`\\\\\\s]{4,512})(\\\\*["'\`])`,
      "gi"
    ),
    replace: around,
  },
  {
    // DB_PASSWORD=value as written in .env files and shells. References such as
    // $OTHER or process.env.X, and code such as TOKEN=read(), are not secrets.
    category: "SECRET_VALUE",
    pattern: /(\b[A-Z0-9_]{0,64}(?:API_?KEY|ACCESS_KEY|PRIVATE_KEY|SECRET(?:_KEY)?|PASSWD|PASSWORD|PASSPHRASE|CREDENTIALS?|TOKEN)(?:_(?:PROD|PRODUCTION|DEV|TEST|STAGING|LIVE|[0-9]{1,2}))?=)(?!<REDACTED:|process\.|import\.|\$)([^\s"'`<>()[\]{}\\]{6,512})(?![(\w])/g,
    replace: around,
  },
  {
    // Home folders usually carry the seller's name. Every use gets the same
    // marker, so two mentions of one path still match. -Users-name- is how agents
    // write a path as a folder name.
    category: "HOME_USER",
    pattern: /((?<![\w.-])\/(?:Users|home)\/|\b[A-Z]:\\{1,2}Users\\{1,2}|-Users-)(?!Shared\b)([^/\\\s"'`<>:;,()-]{1,64})/g,
    replace: (match) => `${match[1] ?? ""}<REDACTED:HOME_USER>`,
  },
  // The length limits keep this linear on the long encrypted strings agents send.
  { category: "EMAIL", pattern: /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/gi },
];

const increment = (counts: Record<string, number>, category: string): string => {
  const next = (counts[category] ?? 0) + 1;
  counts[category] = next;
  return `<REDACTED:${category}:${next}>`;
};

type RemoveChosenText = (value: string, counts: Record<string, number>) => string;

const redactString = (
  value: string,
  counts: Record<string, number>,
  removeChosen?: RemoveChosenText
): string => {
  let redacted = value;
  for (const detector of detectors) {
    redacted = redacted.replace(detector.pattern, (...found: unknown[]) => {
      // After the groups come the position and the whole text. Read as a group, the
      // position would be written into the trace beside the marker.
      const match = found.slice(0, found.findIndex((item) => typeof item === "number")) as string[];
      const marker = increment(counts, detector.category);
      return detector.replace?.(match, marker) ?? marker;
    });
  }
  return removeChosen ? removeChosen(redacted, counts) : redacted;
};

const redactUnknown = (
  value: unknown,
  counts: Record<string, number>,
  seen: WeakSet<object>,
  removeChosen?: RemoveChosenText
): unknown => {
  if (typeof value === "string") {
    return redactString(value, counts, removeChosen);
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite numbers cannot enter a canonical trace");
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error("Cyclic provider payload");
    }
    seen.add(value);
    const result = value.map((item) => redactUnknown(item, counts, seen, removeChosen));
    seen.delete(value);
    return result;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      throw new Error("Cyclic provider payload");
    }
    seen.add(value);
    const result: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value)) {
      const key = removeChosen ? removeChosen(name, counts) : name;
      if (isForbiddenKey(name)) result[key] = increment(counts, "SECRET_FIELD");
      else if (clientIdentifierKeys.has(name)) result[key] = increment(counts, "CLIENT_IDENTIFIER");
      else result[key] = redactUnknown(item, counts, seen, removeChosen);
    }
    seen.delete(value);
    return result;
  }
  throw new Error(`Unsupported provider payload value: ${typeof value}`);
};

export const stripTransportSecrets = (
  headers: Readonly<Record<string, string>>
): Readonly<Record<string, string>> => {
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (!forbiddenHeaderNames.has(normalized) && !isForbiddenKey(normalized)) {
      safe[normalized] = value;
    }
  }
  return safe;
};

export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite number in canonical JSON");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(Reflect.get(value, key))}`)
      .join(",")}}`;
  }
  throw new Error(`Unsupported canonical JSON value: ${typeof value}`);
};

export const canonicalBytes = (value: unknown): Uint8Array => encoder.encode(canonicalJson(value));

const recordFrom = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};

const stringFrom = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const finiteNumberFrom = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const integerFrom = (value: unknown): number | undefined => {
  const number = finiteNumberFrom(value);
  return number !== undefined && Number.isInteger(number) && number >= 0 ? number : undefined;
};

const structuredFrom = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
};

const messageParts = (value: unknown): readonly GenAiMessagePart[] => {
  if (typeof value === "string") return [{ content: value, type: "text" }];
  if (Array.isArray(value)) return value.flatMap(messageParts);
  const record = recordFrom(value);
  const type = stringFrom(record.type);
  const text = stringFrom(record.text) ?? (
    typeof record.content === "string" && ["input_text", "output_text", "text"].includes(type ?? "")
      ? record.content
      : undefined
  );
  if (text !== undefined) return [{ content: text, type: "text" }];

  const functionCall = recordFrom(record.function);
  const functionName = stringFrom(functionCall.name) ?? stringFrom(record.name);
  if ((type === "function_call" || type === "tool_use" || type === "function") && functionName) {
    const id = stringFrom(record.call_id) ?? stringFrom(record.id);
    const argumentsValue = record.arguments ?? record.input ?? functionCall.arguments;
    if (id === undefined || argumentsValue === undefined) return [];
    return [{
      arguments: structuredFrom(argumentsValue),
      id,
      name: functionName,
      type: "tool_call",
    }];
  }
  if (type === "function_call_output" || type === "tool_result") {
    const id = stringFrom(record.call_id) ?? stringFrom(record.tool_use_id) ?? stringFrom(record.id);
    const responseValue = record.output ?? record.content;
    if (id === undefined || responseValue === undefined) return [];
    return [{
      id,
      response: structuredFrom(responseValue),
      type: "tool_call_response",
    }];
  }
  if (Array.isArray(record.content)) return messageParts(record.content);
  return [];
};

// OpenAI Responses keeps tool activity as separate items with no role. Without
// this mapping a call would be read as something the user typed.
const responsesToolItem = (
  item: Readonly<Record<string, unknown>>
): GenAiInputMessage | undefined => {
  const type = stringFrom(item.type);
  const id = stringFrom(item.call_id) ?? stringFrom(item.id);
  if (type === undefined || id === undefined) return undefined;
  if (type.endsWith("_call_output")) {
    const response = item.output ?? item.content;
    return response === undefined ? undefined : {
      parts: [{ id, response: structuredFrom(response), type: "tool_call_response" }],
      role: "tool",
    };
  }
  if (!type.endsWith("_call")) return undefined;
  const name = stringFrom(item.name) ?? type.slice(0, -"_call".length);
  const argumentsValue = item.arguments ?? item.input ?? item.action ?? {};
  return {
    parts: [{ arguments: structuredFrom(argumentsValue), id, name, type: "tool_call" }],
    role: "assistant",
  };
};

const inputMessage = (
  value: unknown,
  fallbackRole: GenAiInputMessage["role"] = "user"
): GenAiInputMessage | undefined => {
  if (typeof value === "string") return { parts: messageParts(value), role: fallbackRole };
  const record = recordFrom(value);
  const toolItem = responsesToolItem(record);
  if (toolItem !== undefined) return toolItem;
  // Codex lists its tools in an input item; toolDefinitions reads them.
  if (record.type === "additional_tools") return undefined;
  const explicitRole = record.role === "developer" ? "system" : stringFrom(record.role);
  const role = explicitRole === "assistant" || explicitRole === "system" || explicitRole === "tool" || explicitRole === "user"
    ? explicitRole
    : fallbackRole;
  const chatToolResultId = role === "tool" ? stringFrom(record.tool_call_id) : undefined;
  const parts = [
    ...(chatToolResultId === undefined ? messageParts(record.content ?? record.output ?? record.input) : [{
      id: chatToolResultId,
      response: structuredFrom(record.content),
      type: "tool_call_response" as const,
    }]),
    ...(Array.isArray(record.tool_calls) ? record.tool_calls.flatMap(messageParts) : []),
    ...(["tool_use", "tool_result"].includes(String(record.type))
      ? messageParts(record)
      : []),
  ];
  if (parts.length === 0) return undefined;
  const name = stringFrom(record.name);
  const canonicalRole = parts.some((part) => part.type === "tool_call_response") ? "tool" : role;
  return { ...(name === undefined ? {} : { name }), parts, role: canonicalRole };
};

const inputMessages = (request: Readonly<Record<string, unknown>>): readonly GenAiInputMessage[] => {
  const source = Array.isArray(request.messages)
    ? request.messages
    : Array.isArray(request.input)
      ? request.input
      : request.input === undefined
        ? []
        : [request.input];
  return source.flatMap((value) => {
    const message = inputMessage(value);
    return message === undefined ? [] : [message];
  });
};

const systemInstructions = (
  request: Readonly<Record<string, unknown>>
): readonly GenAiMessagePart[] => messageParts(request.instructions ?? request.system);

const toolsFrom = (value: unknown): readonly GenAiToolDefinition[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const tool = recordFrom(entry);
    // A namespace groups other tools; only the tools inside it can be called.
    if (Array.isArray(tool.tools)) return toolsFrom(tool.tools);
    const functionTool = recordFrom(tool.function);
    const type = stringFrom(tool.type) ?? "function";
    const name = stringFrom(functionTool.name) ?? stringFrom(tool.name);
    if (name === undefined) return [];
    const description = stringFrom(functionTool.description) ?? stringFrom(tool.description);
    const parameters = functionTool.parameters ?? tool.parameters ?? tool.input_schema ?? tool.format;
    return [{
      ...(description === undefined ? {} : { description }),
      name,
      ...(parameters === undefined ? {} : { parameters }),
      type,
    }];
  });
};

const toolDefinitions = (
  request: Readonly<Record<string, unknown>>
): readonly GenAiToolDefinition[] => [
  ...toolsFrom(request.tools),
  ...(Array.isArray(request.input) ? request.input : []).flatMap((item) => {
    const record = recordFrom(item);
    return record.type === "additional_tools" ? toolsFrom(record.tools) : [];
  }),
];

const responseRecord = (value: unknown): Readonly<Record<string, unknown>> => {
  const record = recordFrom(value);
  if (!Array.isArray(record.events)) return record;
  for (const event of [...record.events].reverse()) {
    const nested = recordFrom(recordFrom(event).response);
    if (Object.keys(nested).length > 0) {
      if (Array.isArray(nested.output) && nested.output.length > 0) return nested;
      // The ChatGPT backend finishes with an empty output list, so rebuild it
      // from the items it streamed.
      const items = record.events
        .map(recordFrom)
        .filter((streamed) => streamed.type === "response.output_item.done")
        .map((streamed) => streamed.item);
      return items.length > 0 ? { ...nested, output: items } : nested;
    }
  }
  return record;
};

const finishReason = (response: Readonly<Record<string, unknown>>): string => {
  const direct = stringFrom(response.stop_reason) ?? stringFrom(response.finish_reason);
  if (direct) return direct;
  const status = stringFrom(response.status);
  if (status === "completed") return "stop";
  if (status === "incomplete") {
    return stringFrom(recordFrom(response.incomplete_details).reason) ?? "incomplete";
  }
  return status ?? "unknown";
};

const outputMessages = (
  response: Readonly<Record<string, unknown>>
): readonly GenAiOutputMessage[] => {
  if (Array.isArray(response.choices)) {
    return response.choices.flatMap((choice) => {
      const choiceRecord = recordFrom(choice);
      const message = inputMessage(choiceRecord.message ?? choiceRecord.text, "assistant");
      if (!message) return [];
      return [{ ...message, finish_reason: stringFrom(choiceRecord.finish_reason) ?? finishReason(response) }];
    });
  }
  const source = Array.isArray(response.output)
    ? response.output
    : response.content === undefined
      ? []
      : [{ content: response.content, role: "assistant" }];
  const parts = source.flatMap((value) => inputMessage(value, "assistant")?.parts ?? []);
  return parts.length === 0 ? [] : [{ finish_reason: finishReason(response), parts, role: "assistant" }];
};

const stopSequences = (value: unknown): readonly string[] | undefined => {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value as readonly string[];
};

const openAiApiType = (adapter: string): "chat_completions" | "responses" | undefined =>
  adapter.startsWith("openai-responses")
    ? "responses"
    : adapter.startsWith("openai-chat-completions")
      ? "chat_completions"
      : undefined;

export const redactExchange = (
  observed: ObservedProviderExchange,
  policy: CapturePolicyV1
): {
  readonly agentInstructions: readonly string[];
  readonly report: RedactionReport;
  readonly trace: CanonicalTrace;
} => {
  if (policy.pipelineVersion !== OTEL_GENAI_PIPELINE_VERSION) {
    throw new Error(`Capture policy has unsupported pipeline marker: ${policy.pipelineVersion}`);
  }
  if (
    !policy.allowedMethods.includes(observed.method) ||
    !policy.allowedPaths.includes(observed.path) ||
    (policy.successfulResponsesOnly &&
      (observed.responseStatus < 200 || observed.responseStatus >= 300))
  ) {
    throw new Error("Capture policy rejected this provider exchange");
  }

  const replacementCounts: Record<string, number> = {};
  // Redact first, so secrets inside instruction files are gone from both halves.
  const { instructions: agentInstructions, request } = splitAgentInstructions(
    redactUnknown(observed.requestBody, replacementCounts, new WeakSet())
  );
  const response = redactUnknown(observed.responseBody, replacementCounts, new WeakSet());
  const hasCaptureRun = observed.captureRunId !== undefined;
  const hasProjectScope = observed.projectScopeId !== undefined;
  if (hasCaptureRun !== hasProjectScope) {
    throw new Error("Scoped capture requires both project scope and capture run IDs");
  }
  const scoped = hasCaptureRun && hasProjectScope;
  const requestRecord = recordFrom(request);
  const responseValue = responseRecord(response);
  const model = stringFrom(requestRecord.model) ?? redactString(observed.model, replacementCounts);
  const report: RedactionReport = {
    detectorVersion: DETECTOR_VERSION,
    profile: policy.redactionProfile,
    replacements: replacementCounts,
  };
  const messages = inputMessages(requestRecord);
  const outputs = outputMessages(responseValue);
  const instructions = systemInstructions(requestRecord);
  const tools = toolDefinitions(requestRecord);
  const reasons = outputs.map((message) => message.finish_reason);
  const responseModel = stringFrom(responseValue.model);
  const attributes: GenAiSpanAttributes = {
    ...(messages.length === 0 ? {} : { "gen_ai.input.messages": messages }),
    "gen_ai.operation.name": "chat",
    ...(outputs.length === 0 ? {} : { "gen_ai.output.messages": outputs }),
    "gen_ai.provider.name": observed.provider,
    ...(finiteNumberFrom(requestRecord.frequency_penalty) === undefined ? {} : {
      "gen_ai.request.frequency_penalty": finiteNumberFrom(requestRecord.frequency_penalty)!,
    }),
    ...(integerFrom(requestRecord.max_tokens ?? requestRecord.max_completion_tokens) === undefined ? {} : {
      "gen_ai.request.max_tokens": integerFrom(requestRecord.max_tokens ?? requestRecord.max_completion_tokens)!,
    }),
    "gen_ai.request.model": model,
    ...(finiteNumberFrom(requestRecord.presence_penalty) === undefined ? {} : {
      "gen_ai.request.presence_penalty": finiteNumberFrom(requestRecord.presence_penalty)!,
    }),
    ...(integerFrom(requestRecord.seed) === undefined ? {} : { "gen_ai.request.seed": integerFrom(requestRecord.seed)! }),
    ...(stopSequences(requestRecord.stop) === undefined ? {} : {
      "gen_ai.request.stop_sequences": stopSequences(requestRecord.stop)!,
    }),
    ...(typeof requestRecord.stream === "boolean" ? { "gen_ai.request.stream": requestRecord.stream } : {}),
    ...(finiteNumberFrom(requestRecord.temperature) === undefined ? {} : {
      "gen_ai.request.temperature": finiteNumberFrom(requestRecord.temperature)!,
    }),
    ...(finiteNumberFrom(requestRecord.top_p) === undefined ? {} : {
      "gen_ai.request.top_p": finiteNumberFrom(requestRecord.top_p)!,
    }),
    ...(reasons.length === 0 ? {} : { "gen_ai.response.finish_reasons": reasons }),
    ...(stringFrom(responseValue.id) === undefined ? {} : { "gen_ai.response.id": stringFrom(responseValue.id)! }),
    ...(responseModel === undefined ? {} : { "gen_ai.response.model": responseModel }),
    ...(stringFrom(responseValue.status) === undefined ? {} : {
      "gen_ai.response.status": stringFrom(responseValue.status)!,
    }),
    ...(instructions.length === 0 ? {} : { "gen_ai.system_instructions": instructions }),
    ...(tools.length === 0 ? {} : { "gen_ai.tool.definitions": tools }),
    ...(observed.usage.cacheCreationInputTokens === undefined ? {} : {
      "gen_ai.usage.cache_creation.input_tokens": observed.usage.cacheCreationInputTokens,
    }),
    ...(observed.usage.cacheReadInputTokens === undefined ? {} : {
      "gen_ai.usage.cache_read.input_tokens": observed.usage.cacheReadInputTokens,
    }),
    "gen_ai.usage.input_tokens": observed.usage.inputTokens,
    "gen_ai.usage.output_tokens": observed.usage.outputTokens,
    ...(observed.usage.reasoningOutputTokens === undefined ? {} : {
      "gen_ai.usage.reasoning.output_tokens": observed.usage.reasoningOutputTokens,
    }),
    ...(openAiApiType(observed.adapter) === undefined ? {} : {
      "openai.api.type": openAiApiType(observed.adapter)!,
    }),
  };
  return {
    agentInstructions,
    report,
    trace: {
      schema: CANONICAL_TRACE_SCHEMA,
      schemaUrl: OTEL_GENAI_SCHEMA_URL,
      semconvCommit: OTEL_GENAI_SEMCONV_COMMIT,
      span: {
        attributes,
        kind: "CLIENT",
        name: `chat ${model}`,
      },
      traice: {
        adapter: observed.adapter,
        ...(scoped ? {
          captureRunId: observed.captureRunId!,
          projectScopeId: observed.projectScopeId!,
        } : {}),
        capturedAt: observed.capturedAt,
        client: observed.client,
        pipelineVersion: OTEL_GENAI_PIPELINE_VERSION,
        provenance: "provider_exchange",
        providerRequest: request,
        providerResponse: { body: response, statusCode: observed.responseStatus },
        redaction: report,
        traceId: observed.traceId,
      },
    },
  };
};

/** The name each history source gets in traces and summaries. */
export const HISTORY_ADAPTERS = {
  chatgpt: "chatgpt-export/1",
  claude: "claude-export/1",
  "claude-code": "claude-code-history/1",
  codex: "codex-history/1",
  opencode: "opencode-history/1",
} as const satisfies Record<HistorySource, string>;

const markerPattern = /(<(?:REDACTED|WITHHELD):[A-Z_]+(?::\d+)?>)/;
const MINIMUM_CHOSEN_LENGTH = 2;

/**
 * Removes words the person picked, in any letter case. It runs after the
 * detectors: cutting a word out of the middle of a key first would hide the key
 * from them and leave the rest of it behind.
 */
const chosenTextRemover = (words: readonly string[]): RemoveChosenText | undefined => {
  const chosen = [...new Set(words.map((word) => word.trim()).filter((word) => word.length >= MINIMUM_CHOSEN_LENGTH))]
    .sort((left, right) => right.length - left.length)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (chosen.length === 0) return undefined;
  const pattern = new RegExp(chosen.join("|"), "gi");
  return (value, counts) =>
    value
      .split(markerPattern)
      .map((piece, index) => index % 2 === 1 ? piece : piece.replace(pattern, () => increment(counts, "CHOSEN_TEXT")))
      .join("");
};

export interface RedactedMessage {
  readonly message: GenAiInputMessage;
  /** What this one message lost, by kind. */
  readonly removed: Readonly<Record<string, number>>;
}

export interface ChatRedactor {
  readonly agentInstructions: () => readonly string[];
  readonly counts: () => Readonly<Record<string, number>>;
  readonly holdBack: (text: string) => void;
  readonly redact: (message: GenAiInputMessage) => RedactedMessage;
}

/** Works through a chat one message at a time, so a preview shows exactly what would be saved. */
export const createChatRedactor = (removeText: readonly string[] = []): ChatRedactor => {
  const counts: Record<string, number> = {};
  const removeChosen = chosenTextRemover(removeText);
  const splitter = createInstructionSplitter();
  const held = new Set<string>();
  return {
    agentInstructions: () => [...new Set([...splitter.texts(), ...held])],
    counts: () => ({ ...counts }),
    holdBack: (text) => {
      held.add(redactString(text, counts, removeChosen));
    },
    redact: (message) => {
      const before = { ...counts };
      const heldBefore = splitter.texts().length;
      const redacted = splitter.split(
        redactUnknown(message, counts, new WeakSet(), removeChosen)
      ) as GenAiInputMessage;
      const heldBack = splitter.texts().length - heldBefore;
      return {
        message: redacted,
        removed: {
          ...Object.fromEntries(
            Object.entries(counts)
              .map(([kind, count]) => [kind, count - (before[kind] ?? 0)] as const)
              .filter(([, count]) => count > 0)
          ),
          ...(heldBack > 0 ? { AGENT_INSTRUCTIONS: heldBack } : {}),
        },
      };
    },
  };
};

export interface RedactChatOptions {
  /** Called between messages, so a long chat doesn't freeze whatever else is running. */
  readonly pause?: () => Promise<void> | void;
  /** Extra words the person wants gone. */
  readonly removeText?: readonly string[];
}

export const redactImportedChat = async (
  chat: ImportedChat,
  policy: CapturePolicyV1,
  options: RedactChatOptions = {}
): Promise<{
  readonly agentInstructions: readonly string[];
  readonly report: RedactionReport;
  readonly trace: CanonicalTrace;
}> => {
  if (policy.pipelineVersion !== OTEL_GENAI_PIPELINE_VERSION) {
    throw new Error(`Capture policy has unsupported pipeline marker: ${policy.pipelineVersion}`);
  }
  if (chat.messages.length === 0) throw new Error("An imported chat needs at least one message");
  const redactor = createChatRedactor(options.removeText);
  const messages: GenAiInputMessage[] = [];
  for (const message of chat.messages) {
    messages.push(redactor.redact(message).message);
    await options.pause?.();
  }
  for (const text of chat.instructions) {
    redactor.holdBack(text);
    await options.pause?.();
  }
  const report: RedactionReport = {
    detectorVersion: DETECTOR_VERSION,
    profile: policy.redactionProfile,
    replacements: redactor.counts(),
  };
  return {
    agentInstructions: redactor.agentInstructions(),
    report,
    trace: {
      schema: IMPORTED_TRACE_SCHEMA,
      schemaUrl: OTEL_GENAI_SCHEMA_URL,
      semconvCommit: OTEL_GENAI_SEMCONV_COMMIT,
      span: {
        attributes: {
          "gen_ai.input.messages": messages,
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": chat.provider,
          "gen_ai.request.model": chat.model,
          "gen_ai.usage.input_tokens": chat.usage.inputTokens,
          "gen_ai.usage.output_tokens": chat.usage.outputTokens,
        },
        kind: "CLIENT",
        name: `chat ${chat.model}`,
      },
      traice: {
        adapter: HISTORY_ADAPTERS[chat.source],
        capturedAt: chat.endedAt,
        client: chat.source,
        pipelineVersion: OTEL_GENAI_PIPELINE_VERSION,
        provenance: "imported_transcript",
        redaction: report,
        traceId: chat.traceId,
        transcript: {
          endedAt: chat.endedAt,
          messageCount: messages.length,
          picturesLeftOut: chat.picturesLeftOut,
          startedAt: chat.startedAt,
          tokenCountBasis: chat.tokenCountBasis,
        },
      },
    },
  };
};

export const containsKnownSecret = (value: string): boolean =>
  detectors.some(({ pattern }) => {
    pattern.lastIndex = 0;
    const match = pattern.test(value);
    pattern.lastIndex = 0;
    return match;
  });
