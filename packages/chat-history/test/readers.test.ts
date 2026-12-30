import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chatKeyFor, createHistoryReaders, type HistoryPlace, liveSessionId, type ScanEvent } from "../src";
import { claudeCodeFolders, codexFolders, openCodeFolders, projectFolder } from "../src/locations";
import { CANARY, claudeCodeSession, codexSession, FAKE, makeHistory } from "./make-history";

const collect = async (events: AsyncGenerator<ScanEvent>): Promise<ScanEvent[]> => {
  const found: ScanEvent[] = [];
  for await (const event of events) found.push(event);
  return found;
};
const chatsIn = (events: readonly ScanEvent[]) => events.flatMap((event) => event.kind === "chat" ? [event.chat] : []);

/** Every file under a folder with its size and time, to prove nothing was touched. */
const fingerprint = async (folder: string): Promise<readonly string[]> => {
  const names = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  return (await Promise.all(names.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    const { mtimeMs, size } = await stat(path);
    return `${path} ${size} ${mtimeMs}`;
  }))).sort();
};

describe("finding past chats", () => {
  let home: string;
  let place: HistoryPlace;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "traicer-history-"));
    place = { environment: {}, home, system: "darwin" };
    await makeHistory(home, 40, "/Users/sam/work");
  });
  afterAll(() => rm(home, { force: true, recursive: true }));

  test("lists each tool's chats with their project and dates, and passes over helpers", async () => {
    const readers = createHistoryReaders(place);
    const [claude, codex, openCode] = await Promise.all([
      collect(readers["claude-code"].find(new Map())),
      collect(readers.codex.find(new Map())),
      collect(readers.opencode.find(new Map())),
    ]);
    expect([chatsIn(claude).length, chatsIn(codex).length, chatsIn(openCode).length]).toEqual([24, 8, 8]);
    expect(codex.filter((event) => event.kind === "ignored")).toEqual([
      { kind: "ignored", reason: "helper" },
      { kind: "ignored", reason: "helper" },
    ]);
    const first = chatsIn(claude).find(({ location }) => location.includes(claudeCodeSession(1)))!;
    expect(first).toMatchObject({ project: "/Users/sam/work/bakery-orders", source: "claude-code" });
    expect(first.endedAt).toBeGreaterThan(first.startedAt);
    // Codex squeezes archived chats, and they are found all the same.
    expect(chatsIn(codex).some(({ location }) => location.endsWith(".zst"))).toBeTrue();
  });

  test("only opens chats that changed since the last look", async () => {
    const reader = createHistoryReaders(place)["claude-code"];
    const before = chatsIn(await collect(reader.find(new Map())));
    const known = new Map(before.map((chat) => [chat.location, { modifiedAt: chat.fileModifiedAt, sizeBytes: chat.sizeBytes }]));
    await appendFile(before[0]!.location, "\n");
    const again = await collect(reader.find(known));
    expect(chatsIn(again).map(({ location }) => location)).toEqual([before[0]!.location]);
    expect(again.filter(({ kind }) => kind === "same")).toHaveLength(before.length - 1);
  });

  test("reads who said what, once each, with instruction files kept apart", async () => {
    const readers = createHistoryReaders(place);
    const claude = chatsIn(await collect(readers["claude-code"].find(new Map())));
    const chat = await readers["claude-code"].read(claude.find(({ location }) => location.includes(claudeCodeSession(1)))!.location);
    expect(chat.messages.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant", "tool", "assistant"]);
    expect(chat.messages[1]!.parts.map(({ type }) => type)).toEqual(["text", "tool_call"]);
    expect(chat).toMatchObject({ model: "claude-opus-5-6", provider: "anthropic", tokenCountBasis: "reported" });
    // Each reply's total is written on every one of its lines, and counts once.
    expect(chat.usage).toEqual({ inputTokens: 4012, outputTokens: 180 * 3 + 60 });
    expect(chat.instructions.join()).toContain(CANARY);
    // The copy of the whole request isn't part of the chat.
    expect(JSON.stringify(chat.messages)).not.toContain(CANARY);

    const codex = chatsIn(await collect(readers.codex.find(new Map())));
    for (const { location } of codex) {
      const read = await readers.codex.read(location);
      expect(read.messages[0]).toMatchObject({ role: "user" });
      expect(JSON.stringify(read.messages)).not.toContain("environment_context");
      expect(read.instructions).toHaveLength(2);
      expect(read.provider).toBe("openai");
    }
    const openCode = chatsIn(await collect(readers.opencode.find(new Map())));
    const other = await readers.opencode.read(openCode[0]!.location);
    expect(other).toMatchObject({ model: "glm-5", provider: "other" });
    expect(await readers.opencode.title(openCode[0]!.location)).toBeString();
  });

  test("changes nothing in a tool's own folder", async () => {
    const before = await fingerprint(home);
    const readers = createHistoryReaders(place);
    for (const reader of Object.values(readers)) {
      for (const { location } of chatsIn(await collect(reader.find(new Map())))) {
        await reader.read(location);
        await reader.title(location);
      }
    }
    expect(await fingerprint(home)).toEqual(before);
  });

  test("reads OpenCode's older files, and its newest tables", async () => {
    const older = await mkdtemp(join(tmpdir(), "traicer-opencode-"));
    const storage = join(older, ".local", "share", "opencode", "storage");
    const write = async (path: string, value: unknown) => {
      await mkdir(join(storage, path, ".."), { recursive: true });
      await writeFile(join(storage, path), JSON.stringify(value));
    };
    await write("session/p1/ses_older1.json", { directory: "/work/a", id: "ses_older1", time: { created: 1_790_000_000_000, updated: 1_790_000_060_000 } });
    await write("message/ses_older1/msg_0001.json", { id: "msg_0001", role: "user", time: { created: 1_790_000_000_000 } });
    await write("message/ses_older1/msg_0002.json", { id: "msg_0002", modelID: "claude-sonnet-5-6", providerID: "opencode", role: "assistant", time: { created: 1_790_000_010_000 } });
    await write("part/msg_0001/prt_1.json", { text: "Hello from a file", type: "text" });
    await write("part/msg_0002/prt_1.json", { text: "Hello back", type: "text" });
    // A question that never got an answer.
    await write("session/p1/ses_older2.json", { directory: "/work/a", id: "ses_older2", time: { created: 1, updated: 2 } });
    await write("message/ses_older2/msg_0003.json", { id: "msg_0003", role: "user" });
    const reader = createHistoryReaders({ environment: {}, home: older, system: "linux" }).opencode;
    const events = await collect(reader.find(new Map()));
    expect(chatsIn(events)).toHaveLength(1);
    expect(events).toContainEqual({ kind: "ignored", reason: "empty" });
    expect(await reader.read(chatsIn(events)[0]!.location)).toMatchObject({ provider: "anthropic", tokenCountBasis: "estimated" });

    const newest = await mkdtemp(join(tmpdir(), "traicer-opencode-"));
    await mkdir(join(newest, "opencode"));
    const database = new Database(join(newest, "opencode", "opencode.db"), { create: true });
    database.exec(`
      create table session_v2 (id text, parent_id text, directory text, time_created integer, time_updated integer);
      create table session_message (id text, session_id text, type text, seq integer, data text);
      create table session_part (message_id text, session_id text, ordinal integer, type text, data text);
      insert into session_v2 values ('ses_newest1', null, '/work/b', 1790000000000, 1790000060000);
      insert into session_message values ('msg_1', 'ses_newest1', 'user', 1, '{"text":"Hello","time":{"created":1790000000000}}');
      insert into session_message values ('msg_2', 'ses_newest1', 'assistant', 2, '{"model":{"id":"gpt-5","providerID":"openai"},"content":[{"type":"text","text":"Hi"}]}');
    `);
    database.close();
    const latest = createHistoryReaders({ environment: { XDG_DATA_HOME: newest }, home: older, system: "linux" }).opencode;
    const [found] = chatsIn(await collect(latest.find(new Map())));
    const chat = await latest.read(found!.location);
    expect(chat.messages.map(({ parts, role }) => [role, parts[0]?.content])).toEqual([["user", "Hello"], ["assistant", "Hi"]]);
    await Promise.all([older, newest].map((folder) => rm(folder, { recursive: true })));
  });

  test("follows each tool's own folder setting, on every system", () => {
    const moved = { environment: { CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x", XDG_DATA_HOME: "/d" }, home: "/home/sam", system: "linux" as const };
    expect(claudeCodeFolders(moved)).toEqual([join("/c", "projects")]);
    expect(codexFolders(moved)).toEqual([join("/x", "sessions"), join("/x", "archived_sessions")]);
    expect(openCodeFolders(moved)).toEqual([join("/d", "opencode")]);
    const windows = { environment: { APPDATA: "R", LOCALAPPDATA: "L" }, home: "H", system: "win32" as const };
    expect(openCodeFolders(windows)).toEqual([join("H", ".local", "share", "opencode"), join("L", "opencode"), join("R", "opencode")]);
    // Copies an agent works in belong to one project.
    expect(projectFolder("/Users/sam/app/.claude/worktrees/fix-1")).toBe("/Users/sam/app");
    expect(projectFolder("/Users/sam/.t3/worktrees/app/one")).toBe("/Users/sam/.t3/worktrees/app");
    expect(projectFolder("C:\\work\\app")).toBe("C:\\work\\app");
  });

  test("gives a live recording and its saved file the same code", () => {
    const claude = claudeCodeSession(1);
    expect(liveSessionId("claude-code", {}, { metadata: { user_id: `user_ab_account__session_${claude}` } })).toBe(claude);
    expect(liveSessionId("claude-code", {}, { metadata: { user_id: JSON.stringify({ session_id: claude }) } })).toBe(claude);
    expect(liveSessionId("codex", {}, { prompt_cache_key: codexSession(1) })).toBe(codexSession(1));
    expect(liveSessionId("opencode", { "x-opencode-session": "ses_abc12345" }, {})).toBe("ses_abc12345");
    expect(liveSessionId("codex", {}, { prompt_cache_key: "has spaces in it" })).toBeUndefined();
    expect(chatKeyFor("claude-code", claude.toUpperCase())).toBe(chatKeyFor("claude-code", claude));
    expect(chatKeyFor("codex", claude)).not.toBe(chatKeyFor("claude-code", claude));
  });

  test("survives a damaged file", async () => {
    const reader = createHistoryReaders(place)["claude-code"];
    const [chat] = chatsIn(await collect(reader.find(new Map())));
    const original = await readFile(chat!.location, "utf8");
    await writeFile(chat!.location, `not json\n${original}{"type":"assistant","message":{"content":`);
    expect((await reader.read(chat!.location)).messages.length).toBeGreaterThan(1);
  });

  test("keeps invented secrets out of the repository's own checks", () => {
    // If this changes, the tests that search for it would silently stop meaning anything.
    for (const value of Object.values(FAKE)) expect(value).toContain(CANARY);
  });
});
