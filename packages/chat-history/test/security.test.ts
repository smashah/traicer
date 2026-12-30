import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatProblem, createExportShelf, createHistoryReaders, type ScanEvent } from "../src";
import { jsonItems } from "../src/json-items";
import { CANARY, chatGptExport, claudeCodeChat, claudeCodeSession, claudeExport, FAKE, makeZip } from "./make-history";

const LIMIT = 64 * 1024 * 1024;
async function* pieces(bytes: Uint8Array | string, size = 7_001): AsyncGenerator<Uint8Array> {
  const buffer = Buffer.from(bytes);
  for (let offset = 0; offset < buffer.length; offset += size) yield buffer.subarray(offset, offset + size);
}
const codeOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(() => "nothing went wrong", (error: unknown) => error instanceof ChatProblem ? error.code : `unexpected ${String(error)}`);

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "traicer-security-"));
});
afterAll(() => rm(folder, { force: true, recursive: true }));

describe("a tool's folder can't lead Traicer elsewhere", () => {
  test("links are never followed, and paths outside are refused", async () => {
    const home = join(folder, "home");
    const project = join(home, ".claude", "projects", "-work-a");
    const outside = join(folder, "outside");
    await Promise.all([project, outside].map((path) => mkdir(path, { recursive: true })));
    const chat = (seed: number) => claudeCodeChat({ project: "/work/a", seed, task: "Hello", time: 1_790_000_000_000 });
    const real = join(project, `${claudeCodeSession(1)}.jsonl`);
    const secret = join(outside, `${claudeCodeSession(2)}.jsonl`);
    await writeFile(real, chat(1));
    await writeFile(secret, chat(2));
    await symlink(secret, join(project, `${claudeCodeSession(2)}.jsonl`));
    await symlink(outside, join(home, ".claude", "projects", "-work-linked"));

    const reader = createHistoryReaders({ environment: {}, home, system: "linux" })["claude-code"];
    const events: ScanEvent[] = [];
    for await (const event of reader.find(new Map())) events.push(event);
    expect(events.flatMap((event) => event.kind === "chat" ? [event.chat.location] : [])).toEqual([real]);

    // A saved location that has since been swapped for a link, or was never inside.
    expect(await codeOf(reader.read(join(project, `${claudeCodeSession(2)}.jsonl`)))).toBe("unsafe_file");
    expect(await codeOf(reader.read(secret))).toBe("unsafe_file");
    expect(await codeOf(reader.read(join(project, "..", "..", "..", "..", "outside", `${claudeCodeSession(2)}.jsonl`)))).toBe("unsafe_file");
  });
});

describe("added files are treated as hostile", () => {
  const shelf = () => createExportShelf(join(folder, "added"));

  test("reads real exports, whole or zipped, and keeps only the answer the person kept", async () => {
    const chatGpt = shelf();
    const added = await chatGpt.add(pieces(makeZip({ "export/conversations.json": chatGptExport(3), "export/chat.html": "<script>1</script>" })), LIMIT);
    expect(added.chats).toHaveLength(3);
    const chat = await chatGpt.read(added.chats[0]!.location);
    expect(chat).toMatchObject({ picturesLeftOut: 1, provider: "openai", source: "chatgpt", tokenCountBasis: "estimated" });
    expect(JSON.stringify(chat.messages)).not.toContain("written again");
    expect(chat.instructions).toEqual([`I work for ${CANARY}`]);
    expect(await chatGpt.title(added.chats[0]!.location)).toBe("Reply to a customer 1");

    const claude = await chatGpt.add(pieces(claudeExport(2)), LIMIT);
    expect(claude.chats.map(({ source }) => source)).toEqual(["claude", "claude"]);
    const meal = await chatGpt.read(claude.chats[0]!.location);
    expect(meal).toMatchObject({ picturesLeftOut: 1, provider: "anthropic" });
    expect(JSON.stringify(meal)).not.toContain(CANARY);
    await chatGpt.clear();
    expect(await codeOf(chatGpt.read(claude.chats[0]!.location))).toBe("gone");
  });

  test("leaves nothing readable on disk, and nothing at all afterwards", async () => {
    const files = shelf();
    const { chats } = await files.add(pieces(makeZip({ "conversations.json": chatGptExport(40) })), LIMIT);
    const names = await readdir(join(folder, "added"));
    expect(names).toHaveLength(1);
    const kept = await readFile(join(folder, "added", names[0]!));
    for (const text of [CANARY, FAKE.email, "Reply to a customer", "conversation_id"]) expect(kept.includes(text)).toBeFalse();
    // It still reads back exactly, from anywhere in the file.
    expect((await files.read(chats[39]!.location)).messages).toHaveLength(2);
    await files.clear();
    expect(await readdir(join(folder, "added"))).toEqual([]);
  });

  test("stops a ZIP that unpacks into far more than a real one", async () => {
    const files = shelf();
    const bomb = makeZip({ "conversations.json": `[{"mapping":"${" ".repeat(80 * 1024 * 1024)}"}]` });
    expect(bomb.length).toBeLessThan(200_000);
    expect(await codeOf(files.add(pieces(bomb, 60_000), LIMIT))).toBe("too_big");
    // One that lies about its size gets no further.
    const lying = Buffer.from(bomb);
    lying.writeUInt32LE(10, lying.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
    expect(await codeOf(files.add(pieces(lying, 60_000), LIMIT))).toBe("too_big");
    expect(await codeOf(files.add(pieces(Buffer.alloc(2048)), 1024))).toBe("too_big");
    expect(await readdir(join(folder, "added"))).toEqual([]);
  });

  test("refuses names that try to climb out, and files that aren't an export", async () => {
    const files = shelf();
    for (const name of ["../conversations.json", "a/../../conversations.json", "/etc/conversations.json", "C:\\conversations.json", "a\0/conversations.json"]) {
      expect(await codeOf(files.add(pieces(makeZip({ [name]: chatGptExport(1) })), LIMIT)), name).toBe("not_an_export");
    }
    const broken = makeZip({ "conversations.json": chatGptExport(1) });
    for (const content of [
      "", "PK", "hello", "[]", "{}", '[{"a":1}]', "[1,2]", chatGptExport(1).slice(0, -5), `${chatGptExport(1)}[]`,
      makeZip({ "photos.json": chatGptExport(1) }), broken.subarray(0, broken.length - 30), Buffer.concat([Buffer.from("PK"), Buffer.alloc(200, 255)]),
    ]) expect(await codeOf(files.add(pieces(content), LIMIT))).toBe("not_an_export");
    expect(await readdir(join(folder, "added"))).toEqual([]);
  });

  test("isn't caught out by a loop of replies or odd names", async () => {
    const files = shelf();
    const looped = JSON.stringify([{
      conversation_id: "loop-conversation-1",
      current_node: "b",
      mapping: {
        a: { id: "a", message: { author: { role: "user" }, content: { content_type: "text", parts: ["Hi"] } }, parent: "b" },
        b: { id: "b", message: { author: { role: "assistant" }, content: { content_type: "text", parts: ["Hello"] } }, parent: "a" },
        c: { parent: "__proto__" },
      },
    }]);
    const { chats } = await files.add(pieces(looped), LIMIT);
    expect((await files.read(chats[0]!.location)).messages).toHaveLength(2);
    await files.clear();
  });

  test("takes a list apart the same way however it arrives", async () => {
    const value = [{ a: "]}\\\"{[", b: [1, { c: "é\u2028" }] }, { d: {} }];
    for (const size of [1, 2, 3, 5, 1000]) {
      const items: unknown[] = [];
      for await (const item of jsonItems(pieces(` \n${JSON.stringify(value)} `, size) as AsyncIterable<Buffer>)) items.push(JSON.parse(item.toString()));
      expect(items).toEqual(value);
    }
  });
});
