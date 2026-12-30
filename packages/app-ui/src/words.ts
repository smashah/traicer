import type { HistorySource } from "@traice/domain";

const DAY_MS = 86_400_000;

export const TOOL_NAMES: Readonly<Record<HistorySource, string>> = {
  chatgpt: "ChatGPT",
  claude: "Claude app",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
};
export const toolName = (client: string | undefined): string =>
  client && Object.hasOwn(TOOL_NAMES, client) ? TOOL_NAMES[client as HistorySource] : client ?? "Unknown tool";

/** One name for each kind of thing Traicer takes out: [one, many]. */
const REMOVED_NAMES: Readonly<Record<string, readonly [string, string]>> = {
  AGENT_INSTRUCTIONS: ["instruction file or note", "instruction files and notes"],
  AUTHORIZATION: ["sign-in token", "sign-in tokens"],
  AWS_KEY: ["Amazon key", "Amazon keys"],
  CHOSEN_TEXT: ["word you chose", "words you chose"],
  CLIENT_IDENTIFIER: ["tool ID", "tool IDs"],
  DATABASE_URL: ["database address", "database addresses"],
  EMAIL: ["email address", "email addresses"],
  GITHUB_TOKEN: ["GitHub token", "GitHub tokens"],
  GITLAB_TOKEN: ["GitLab token", "GitLab tokens"],
  GOOGLE_KEY: ["Google key", "Google keys"],
  HOME_USER: ["computer user name", "computer user names"],
  HUGGINGFACE_TOKEN: ["Hugging Face token", "Hugging Face tokens"],
  JWT: ["sign-in token", "sign-in tokens"],
  NPM_TOKEN: ["npm token", "npm tokens"],
  OPENAI_KEY: ["AI company key", "AI company keys"],
  PRIVATE_KEY: ["private key", "private keys"],
  PYPI_TOKEN: ["PyPI token", "PyPI tokens"],
  SECRET_FIELD: ["secret field", "secret fields"],
  SECRET_VALUE: ["password or secret", "passwords and secrets"],
  SENDGRID_KEY: ["SendGrid key", "SendGrid keys"],
  SLACK_TOKEN: ["Slack token", "Slack tokens"],
  STRIPE_KEY: ["Stripe key", "Stripe keys"],
  URL_PASSWORD: ["password in a web address", "passwords in web addresses"],
};
export const removedName = (kind: string, count = 1): string => {
  const names = REMOVED_NAMES[kind] ?? ["private detail", "private details"];
  return names[count === 1 ? 0 : 1];
};
export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

export const WARNINGS: Readonly<Record<string, string>> = {
  business_words: "It mentions things like clients, contracts or personal records.",
  keys_found: "Keys or passwords were found. Traicer took them out, but it's safest to replace them too.",
  many_removals: "A lot was taken out, so there may be more that Traicer missed.",
  people: "Several people's email addresses were in it.",
};

export const FAILURES: Readonly<Record<string, string>> = {
  empty: "Nothing to save: it has no answer from the AI",
  gone: "The chat isn't on this computer any more",
  not_an_export: "Traicer couldn't read it",
  storage: "Your storage didn't accept it",
  too_big: "Too big to save",
  unreadable: "Traicer couldn't read it",
  unsafe_file: "It points outside the tool's own folder",
};

const numbers = new Intl.NumberFormat("en-GB");
export const number = (value: number): string => numbers.format(value);
export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${number(count)} ${count === 1 ? one : many}`;

export const size = (bytes: number): string => {
  if (bytes < 1024) return "Under 1 KB";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
};

const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", hour: "2-digit", minute: "2-digit", month: "short" });
export const day = (time: number, now = Date.now()): string => {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  if (time >= startOfToday && time < startOfToday + DAY_MS) return "Today";
  if (time >= startOfToday - DAY_MS && time < startOfToday) return "Yesterday";
  return dayFormat.format(time);
};
export const moment = (time: number | string): string => timeFormat.format(new Date(time));
export const days = (from: number, until: number): string => {
  const [first, last] = [day(from), day(until)];
  return first === last ? last : `${first} to ${last}`;
};

export const folderName = (path: string | null | undefined): string => {
  if (!path) return "Not in a project";
  return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
};
/** The home folder is the same for every project, and has the person's name in it. */
export const folderPath = (path: string): string =>
  path.replace(/^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Z]:\\Users\\[^\\]+)(?=[/\\]|$)/, "~");

export const removedTotal = (removed: Readonly<Record<string, number>> | undefined): number =>
  Object.values(removed ?? {}).reduce((sum, count) => sum + count, 0);

export const removedList = (removed: Readonly<Record<string, number>>): readonly { readonly count: number; readonly name: string }[] => {
  const byName = new Map<string, { count: number; kind: string }>();
  for (const [kind, count] of Object.entries(removed)) {
    if (count <= 0) continue;
    const key = removedName(kind, 2);
    const known = byName.get(key);
    byName.set(key, { count: (known?.count ?? 0) + count, kind });
  }
  return [...byName.values()]
    .sort((left, right) => right.count - left.count)
    .map(({ count, kind }) => ({ count, name: removedName(kind, count) }));
};
