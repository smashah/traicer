import { createHash } from "node:crypto";

import type { HistorySource } from "@traice/domain";

const SESSION_ID = /^[A-Za-z0-9_-]{8,80}$/;
const CLAUDE_SESSION = /(?:session_|"session_id"\s*:\s*")([0-9a-f-]{36})/i;

/**
 * A one-way code for one chat in one tool. A live recording and the tool's own
 * file give the same code, which is how Traicer knows it already has a chat.
 */
export const chatKeyFor = (source: HistorySource, sessionId: string): string =>
  createHash("sha256").update(`traicer.chat/1\n${source}\n${sessionId.trim().toLowerCase()}`).digest("hex");

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};

/** Reads the session ID a coding tool sends its provider with every call. */
export const liveSessionId = (
  client: string,
  headers: Readonly<Record<string, string>>,
  requestBody: unknown
): string | undefined => {
  const body = record(requestBody);
  const candidates: unknown[] = [];
  if (client === "claude-code") {
    candidates.push(headers["x-claude-code-session-id"]);
    const userId = record(body.metadata).user_id;
    if (typeof userId === "string") candidates.push(CLAUDE_SESSION.exec(userId)?.[1]);
  } else if (client === "codex") {
    candidates.push(body.prompt_cache_key, headers["thread-id"], headers["session-id"], headers.session_id);
  } else if (client === "opencode") {
    candidates.push(headers["x-opencode-session"], headers["x-session-affinity"], body.prompt_cache_key);
  }
  return candidates.find((value): value is string => typeof value === "string" && SESSION_ID.test(value));
};
