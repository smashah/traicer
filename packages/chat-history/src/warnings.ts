import type { ImportedChat } from "@traice/domain";

export type ChatWarning = "business_words" | "keys_found" | "many_removals" | "people";

/** Past this, a chat was probably about something private and deserves a look. */
export const MANY_REMOVALS = 40;
const MANY_PEOPLE = 3;
const MANY_BUSINESS_WORDS = 4;

const KEY_KINDS = [
  "AWS_KEY", "DATABASE_URL", "GITHUB_TOKEN", "GITLAB_TOKEN", "GOOGLE_KEY", "NPM_TOKEN", "OPENAI_KEY",
  "PRIVATE_KEY", "SLACK_TOKEN", "STRIPE_KEY", "URL_PASSWORD",
];
// Counts and dots don't name anyone, and neither do these addresses.
const NOBODY = /@(?:example\.(?:com|org|net)|users\.noreply\.github\.com|localhost)$|^(?:git|noreply|no-reply)@/i;
const EMAIL = /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/gi;
const BUSINESS_WORDS =
  /\b(?:confidential|non-disclosure|\bNDA\b|our client|the client's|client's|customer data|invoice number|passport number|date of birth|national insurance|social security number|medical record|patient record|payroll|bank account number|sort code|IBAN)\b/gi;

/**
 * Signs that a chat may hold someone else's private details. It gives back the
 * kind of sign and nothing from the chat, so the result is safe to keep.
 */
export const findWarnings = async (
  chat: ImportedChat,
  removed: Readonly<Record<string, number>>,
  pause: () => Promise<void> | void = () => undefined
): Promise<readonly ChatWarning[]> => {
  const people = new Set<string>();
  let businessWords = 0;
  const look = (value: unknown): void => {
    if (typeof value === "string") {
      if (people.size < MANY_PEOPLE) {
        for (const [address] of value.matchAll(EMAIL)) if (!NOBODY.test(address)) people.add(address.toLowerCase());
      }
      if (businessWords < MANY_BUSINESS_WORDS) businessWords += value.match(BUSINESS_WORDS)?.length ?? 0;
    } else if (Array.isArray(value)) for (const item of value) look(item);
    else if (value !== null && typeof value === "object") for (const item of Object.values(value)) look(item);
  };
  for (const message of chat.messages) {
    look(message.parts);
    await pause();
  }
  // Home folder names are in nearly every chat, so they say nothing about this one.
  const total = Object.entries(removed)
    .filter(([kind]) => kind !== "HOME_USER" && kind !== "AGENT_INSTRUCTIONS")
    .reduce((sum, [, count]) => sum + count, 0);
  return [
    ...(KEY_KINDS.some((kind) => (removed[kind] ?? 0) > 0) ? ["keys_found" as const] : []),
    ...(people.size >= MANY_PEOPLE ? ["people" as const] : []),
    ...(businessWords >= MANY_BUSINESS_WORDS ? ["business_words" as const] : []),
    ...(total >= MANY_REMOVALS ? ["many_removals" as const] : []),
  ];
};
