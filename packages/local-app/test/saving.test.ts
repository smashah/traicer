import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { base64UrlToBytes, decryptTraceEnvelope } from "@traice/crypto";

import { CANARY, chatGptExport, FAKE, makeHistory, makeZip } from "../../chat-history/test/make-history";
import type { AppOverview, ChatPreview, ListedChat, SavedTracePage } from "../src/contract";
import { SESSION_HEADER } from "../src/contract";
import { BUCKET_KEY, startBucket, startTestApp } from "./support";

const CHATS = 30;
let app: Awaited<ReturnType<typeof startTestApp>>;
let bucket: ReturnType<typeof startBucket>;
beforeEach(async () => {
  app = await startTestApp();
  bucket = startBucket();
  await makeHistory(app.home, CHATS);
});
afterEach(async () => {
  await app.end();
  await bucket.stop();
});

const look = async (): Promise<AppOverview> => {
  await app.ask("/scan", {});
  return app.until(({ scan }) => !scan.isRunning && scan.finishedAt !== undefined);
};
const connectStorage = () => app.ask("/storage", {
  accessKeyId: BUCKET_KEY, bucket: "sessions", endpoint: bucket.endpoint, kind: "other", secretAccessKey: "test-secret",
});
const list = async (filter: object = {}) =>
  (await app.ask<{ chats: ListedChat[]; total: number }>("/chats", { ...filter, limit: 200 })).body;
const choose = async (filter: object, choice: string | null = "selected") =>
  (await app.ask<{ changed: number }>("/chats/choose", { choice, filter })).body.changed;
const save = async (): Promise<AppOverview> => {
  await app.ask("/save", { action: "start", allowed: true });
  return app.until(({ save: { state } }) => state === "idle");
};
interface Opened { readonly schema: string; readonly traice?: { readonly provenance: string } }
/** Opens everything in the bucket with the key only this computer has. */
const opened = async (): Promise<readonly Opened[]> => {
  const wrappingKey = base64UrlToBytes(app.computer().secrets.vaultKey);
  return Promise.all([...bucket.objects.values()].map(async ({ bytes }) =>
    JSON.parse(new TextDecoder().decode(await decryptTraceEnvelope({ envelope: bytes, wrappingKey }))) as Opened));
};
const traces = async () => (await opened()).filter(({ schema }) => schema.startsWith("traice.otel-genai.trace/"));

describe("from past chats to the seller's own storage", () => {
  test("finds and shows chats with no storage or account, and starts with nothing chosen", async () => {
    const overview = await look();
    expect(overview.chats).toMatchObject({ selected: 0, total: CHATS });
    expect(overview.storage.isConnected).toBe(false);
    expect((await app.ask("/save", { action: "start", allowed: true })).body).toMatchObject({ code: "no_storage" });
    const { chats: [first] } = await list({ source: "claude-code" });
    expect(first?.title).toBeTruthy();
    // Where a chat is kept is this program's business, not the page's.
    expect(Object.keys(first!)).not.toContain("location");
  });

  test("shows before and after, with the private parts marked", async () => {
    await look();
    await choose({ source: "claude-code" });
    await app.ask("/check", { action: "start" });
    const overview = await app.until(({ chats, check }) => check.state === "idle" && chats.selectedChecked === chats.selected);
    expect(overview.removedFromSelected.EMAIL).toBeGreaterThan(0);
    expect(overview.chats.flagged).toBeGreaterThan(0);
    const { chats } = await list({ flagged: true });
    const { body } = await app.ask<ChatPreview>(`/chats/${chats[0]!.chatKey}/preview?changed=yes`);
    const [message] = body.messages;
    const joined = (side: "after" | "before") => message![side].map(({ text }) => text).join("");
    expect(joined("before")).toContain(FAKE.email);
    expect(joined("after")).not.toContain(CANARY);
    expect(message!.before.filter(({ kind }) => kind === "EMAIL").map(({ text }) => text)).toContain(FAKE.email);
    expect(body.heldBack).toBe(1);
  });

  test("asks for a promise first, saves each chat once, and leaves nothing private behind", async () => {
    await look();
    await app.ask("/words", { change: "add", word: "opening hours" });
    await choose({});
    expect((await connectStorage()).body).toEqual({ ok: true });
    for (const allowed of [undefined, false, "true", 1]) {
      expect((await app.ask("/save", { action: "start", allowed })).body).toMatchObject({ code: "not_confirmed" });
    }
    const overview = await save();
    expect(overview.save).toMatchObject({ failed: 0, saved: CHATS });
    expect(overview.traces).toMatchObject({ imported_transcript: CHATS });
    expect(await traces()).toHaveLength(CHATS);

    // What is in the bucket is locked, and the traces hold nothing private once opened.
    for (const { bytes } of bucket.objects.values()) {
      for (const word of [CANARY, "message", "bakery", "claude-opus"]) expect(Buffer.from(bytes).includes(word)).toBe(false);
    }
    for (const trace of await traces()) {
      expect(trace).toMatchObject({ schema: "traice.otel-genai.trace/2", traice: { provenance: "imported_transcript" } });
      expect(JSON.stringify(trace)).not.toContain(CANARY);
      expect(JSON.stringify(trace)).not.toContain("opening hours");
    }
    // Instruction files are kept apart, for a buyer whose signed terms include them.
    const heldBack = (await opened()).filter(({ schema }) => schema === "traice.agent-instructions/1");
    expect(heldBack.length).toBeGreaterThan(0);

    // Nothing a person wrote reaches the folder Traicer keeps on this computer.
    for (const entry of await readdir(app.directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const content = await readFile(join(entry.parentPath, entry.name));
      for (const word of [CANARY, "search box to the orders", "I'll look at how the project"]) expect(content.includes(word)).toBe(false);
    }

    // Again, after looking again and after closing: nothing is saved twice.
    await look();
    expect(await choose({})).toBe(0);
    await app.restart();
    await look();
    expect(await choose({})).toBe(0);
    expect((await app.ask("/save", { action: "start", allowed: true })).body).toMatchObject({ code: "nothing" });
    expect(await traces()).toHaveLength(CHATS);
  });

  test("stops when storage does, keeps its place, and carries on", async () => {
    await look();
    await connectStorage();
    await choose({ source: "claude-code" });
    const wanted = (await app.until(() => true)).chats.selected;
    bucket.break(true);
    await app.ask("/save", { action: "start", allowed: true });
    const paused = await app.until(({ save: { state } }) => state === "paused");
    expect(paused.save).toMatchObject({ pauseReason: "storage", saved: 0 });
    bucket.break(false);
    // It's still there after closing and opening again, and waits to be told.
    await app.restart();
    expect((await app.until(() => true)).save.state).toBe("paused");
    await app.ask("/save", { action: "resume" });
    await app.until(({ save: { state } }) => state === "idle");
    await app.ask("/save", { action: "retry" });
    const done = await app.until(({ chats, save: { state } }) => state === "idle" && chats.queued === 0);
    expect(done.chats).toMatchObject({ failed: 0, saved: wanted });
    expect(await traces()).toHaveLength(wanted);
  }, 60_000);

  test("a chat whose file has gone is reported, and the rest are saved", async () => {
    await look();
    await connectStorage();
    await choose({ source: "claude-code" });
    const folder = join(app.home, ".claude", "projects");
    const [file] = (await readdir(folder, { recursive: true })).filter((name) => name.endsWith(".jsonl"));
    await writeFile(join(folder, file!), "not a chat");
    const overview = await save();
    expect(overview.save.failed).toBe(1);
    expect(overview.chats.failed).toBe(1);
    expect((await list({ status: "failed" })).chats[0]?.failureCode).toBeTruthy();
  });

  test("deletes a saved trace from the bucket", async () => {
    await look();
    await connectStorage();
    const { chats } = await list({ source: "opencode" });
    await choose({ chatKeys: [chats[0]!.chatKey] });
    await save();
    const { body: before } = await app.ask<SavedTracePage>("/traces");
    expect(before.traces).toHaveLength(1);
    expect(await traces()).toHaveLength(1);
    expect((await app.ask(`/traces/${before.traces[0]!.traceId}/delete`, {})).body).toEqual({ ok: true });
    expect(bucket.objects.size).toBe(0);
  });

  test("reads an export, and keeps no readable copy of it", async () => {
    const upload = (body: BodyInit) => fetch(`${app.base()}/api/files`, { body, headers: { [SESSION_HEADER]: app.session() }, method: "POST" });
    const answer = await upload(new Uint8Array(makeZip({ "conversations.json": chatGptExport(3) })));
    expect(await answer.json()).toMatchObject({ chats: 3, source: "chatgpt" });
    for (const entry of await readdir(app.directory, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect((await readFile(join(entry.parentPath, entry.name))).includes(FAKE.email)).toBe(false);
    }
    await connectStorage();
    expect(await choose({ source: "chatgpt" })).toBe(3);
    expect((await save()).save.saved).toBe(3);
    // The same file again brings nothing new.
    await upload(new Uint8Array(makeZip({ "conversations.json": chatGptExport(3) })));
    expect(await choose({ source: "chatgpt" })).toBe(0);
    const refused = await upload("hello");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ code: "not_an_export" });
  });

  test("tells the person when a storage key is wrong, and saves nothing", async () => {
    const answer = await app.ask<{ message: string }>("/storage", {
      accessKeyId: "wrong", bucket: "sessions", endpoint: bucket.endpoint, kind: "other", secretAccessKey: "very-secret-value",
    });
    expect(answer.status).toBe(422);
    expect(answer.body.message).not.toContain("very-secret-value");
    expect((await app.until(() => true)).storage.isConnected).toBe(false);
  });
});
