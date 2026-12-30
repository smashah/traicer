/** The tools a chat can come from. In a file of its own, so the app's screens don't load the schemas with it. */
export const HISTORY_SOURCES = ["claude-code", "codex", "opencode", "chatgpt", "claude"] as const;
export type HistorySource = (typeof HISTORY_SOURCES)[number];
