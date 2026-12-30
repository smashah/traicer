import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { HISTORY_SOURCES } from "@traice/domain/sources";

import { day, FAILURES, folderName, folderPath, removedList, removedName, removedTotal, size, TOOL_NAMES, WARNINGS } from "../src/words";

const SOURCE = join(import.meta.dir, "../src");
const PACKAGES = join(import.meta.dir, "../..");
const sources = async (): Promise<readonly { readonly name: string; readonly text: string }[]> => {
  const names = (await readdir(SOURCE, { recursive: true })).filter((name) => /\.tsx?$/.test(name));
  return Promise.all(names.map(async (name) => ({ name, text: await readFile(join(SOURCE, name), "utf8") })));
};

describe("words people read", () => {
  test("has a plain name for everything Traicer can find, take out or trip over", async () => {
    const pipeline = await readFile(join(PACKAGES, "privacy-pipeline/src/index.ts"), "utf8");
    const kinds = [...pipeline.matchAll(/(?:category: |increment\(counts, )"([A-Z_]+)"/g)].map(([, kind]) => kind!);
    expect(kinds.length).toBeGreaterThan(20);
    for (const kind of [...kinds, "AGENT_INSTRUCTIONS"]) expect([kind, removedName(kind)]).not.toEqual([kind, "private detail"]);
    const problem = await readFile(join(PACKAGES, "chat-history/src/problem.ts"), "utf8");
    const codes = [...problem.matchAll(/"([a-z_]+)"/g)].map(([, code]) => code!);
    expect(codes.length).toBeGreaterThan(4);
    for (const code of [...codes, "storage"]) expect(FAILURES[code]).toBeTruthy();
    const warnings = await readFile(join(PACKAGES, "chat-history/src/warnings.ts"), "utf8");
    for (const [, code] of warnings.matchAll(/\["([a-z_]+)" as const\]/g)) expect(WARNINGS[code!]).toBeTruthy();
    for (const source of HISTORY_SOURCES) expect(TOOL_NAMES[source]).toBeTruthy();
  });

  test("puts one name to several kinds of the same thing", () => {
    expect(removedList({ AUTHORIZATION: 1, EMAIL: 1, JWT: 2, STRIPE_KEY: 0 })).toEqual([
      { count: 3, name: "sign-in tokens" }, { count: 1, name: "email address" },
    ]);
    expect(removedTotal({ EMAIL: 2, JWT: 1 })).toBe(3);
    expect(removedTotal(undefined)).toBe(0);
  });

  test("shows sizes, days and folders the way people say them", () => {
    expect([size(10), size(2048), size(1_500_000), size(3_400_000_000)]).toEqual(["Under 1 KB", "2 KB", "1.4 MB", "3.2 GB"]);
    const now = new Date(2026, 11, 30, 9).getTime();
    expect([day(now, now), day(now - 86_400_000, now), day(new Date(2026, 10, 2).getTime(), now)]).toEqual(["Today", "Yesterday", "2 Nov 2026"]);
    expect([folderName("/Users/sam/work/bakery"), folderName("C:\\Users\\sam\\bakery"), folderName(null)]).toEqual(["bakery", "bakery", "Not in a project"]);
    expect([folderPath("/Users/sam/work"), folderPath("C:\\Users\\sam\\work"), folderPath("/srv/work")]).toEqual(["~/work", "~\\work", "/srv/work"]);
  });
});

describe("the pages", () => {
  test("never turn chat text into HTML, or talk to anywhere else", async () => {
    for (const { name, text } of await sources()) {
      for (const risky of ["dangerouslySetInnerHTML", "innerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "localStorage", "document.cookie"]) {
        // The theme is the one thing kept in the browser.
        if (risky === "localStorage" && name === "theme.ts") continue;
        expect([name, risky, text.includes(risky)]).toEqual([name, risky, false]);
      }
      expect([name, /fetch\(\s*["'`]https?:/.test(text)]).toEqual([name, false]);
    }
  });

  test("use no words from inside the program", async () => {
    // Text between tags, and in quotes with a space in it, is what a person can see.
    for (const { name, text } of await sources()) {
      const seen = [
        ...[...text.matchAll(/>([^<>{}=;]+)</g)].map(([, words]) => words!),
        ...[...text.matchAll(/"([^"\n]* [^"\n]*)"/g)].map(([, words]) => words!).filter((words) => /^[A-Z]/.test(words)),
      ].join("\n");
      const found = seen.match(/\b(manifest|envelope|quarantine|custody|canonical|provenance|ciphertext|payload|daemon|gateway|redact\w*|ingest\w*|egress|metadata)\b/i);
      expect([name, found?.[0]]).toEqual([name, undefined]);
    }
  });
});
