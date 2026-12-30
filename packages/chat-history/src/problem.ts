export type ChatProblemCode =
  | "empty"
  | "gone"
  | "not_an_export"
  | "too_big"
  | "unreadable"
  | "unsafe_file";

/** Says what went wrong with a chat without quoting anything from it. */
export class ChatProblem extends Error {
  constructor(readonly code: ChatProblemCode) {
    super(`The chat could not be used (${code})`);
    this.name = "ChatProblem";
  }
}
