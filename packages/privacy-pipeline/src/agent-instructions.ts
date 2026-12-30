// Coding agents put the user's own files in front of every request: AGENTS.md or
// CLAUDE.md, saved memories, and the list of installed skills. They name people,
// clients and private projects, and secret patterns can't recognise that.

// The agent sends each of these as one complete message part.
const wholePart: readonly RegExp[] = [
  /^\s*# AGENTS\.md instructions\b/,
  /^\s*<user_instructions>/,
  /^\s*<skills_instructions>/,
  /^\s*## Memory\s+You have access to a memory folder\b/,
];

const systemReminder = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const reminderHoldsUserFiles =
  /(?:^|\n)# claudeMd\b|\bContents of [^\n]{1,400}\.md\b|instructions are shown below|memory is shown below|skills are available for use/i;

// OpenCode appends each file to its system prompt under this heading.
const openCodeFiles = /(?:^|\n)Instructions from: (?:\/|~|[A-Z]:\\|https?:\/\/)[^\n]*\n[\s\S]*$/;

export interface SplitRequest {
  readonly instructions: readonly string[];
  readonly request: unknown;
}

export interface InstructionSplitter {
  /** Cuts instruction text out of a value, leaving numbered markers. */
  readonly split: (value: unknown) => unknown;
  /** Position N holds the text behind marker N. */
  readonly texts: () => readonly string[];
}

/** One splitter covers one trace, so the same file gets the same marker each time. */
export const createInstructionSplitter = (): InstructionSplitter => {
  const markers = new Map<string, string>();
  const hold = (text: string): string => {
    const known = markers.get(text);
    if (known) return known;
    const marker = `<WITHHELD:AGENT_INSTRUCTIONS:${markers.size + 1}>`;
    markers.set(text, marker);
    return marker;
  };
  const splitText = (text: string): string => {
    if (wholePart.some((pattern) => pattern.test(text))) return hold(text);
    return text
      .replace(systemReminder, (block) => reminderHoldsUserFiles.test(block) ? hold(block) : block)
      .replace(openCodeFiles, (block) => block.startsWith("\n") ? `\n${hold(block.slice(1))}` : hold(block));
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return splitText(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    }
    return value;
  };
  return { split: walk, texts: () => [...markers.keys()] };
};

export const splitAgentInstructions = (request: unknown): SplitRequest => {
  const splitter = createInstructionSplitter();
  const split = splitter.split(request);
  return { instructions: splitter.texts(), request: split };
};
