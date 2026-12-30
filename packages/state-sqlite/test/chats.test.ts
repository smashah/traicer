import { beforeEach, describe, expect, test } from "bun:test";

import { type FoundChat, openOperationalState } from "../src";

type State = ReturnType<typeof openOperationalState>;

let state: State;
beforeEach(() => {
  state = openOperationalState(":memory:");
});

const chat = (number: number, details: Partial<FoundChat> = {}): FoundChat => ({
  chatKey: String(number).padStart(64, "0"),
  endedAt: 2_000 + number,
  fileModifiedAt: 1_000,
  location: `/history/${number}.jsonl`,
  project: "/work/bakery",
  sizeBytes: 100,
  source: "claude-code",
  startedAt: 1_000 + number,
  ...details,
});
const key = (number: number): string => chat(number).chatKey;
const saved = (number: number, provenance: "imported_transcript" | "provider_exchange"): void => {
  const traceId = `trace-${number}-${provenance}`;
  state.recordObserved(traceId, "2026-11-02T09:00:00.000Z", { chatKey: key(number), client: "claude-code", provenance });
  state.recordEncrypted(traceId, "a".repeat(64), "b".repeat(64));
  state.recordManifestPending(traceId, crypto.randomUUID());
};

describe("chats found on this computer", () => {
  test("nothing starts chosen, and choosing is always the person's own act", () => {
    state.chats.upsert([chat(1), chat(2)], 1);
    expect(state.chats.totals()).toMatchObject({ chats: 2, selected: 0 });
    expect(state.chats.queueSelected()).toBe(0);
    state.chats.upsert([chat(1), chat(2), chat(3)], 2);
    expect(state.chats.totals()).toMatchObject({ chats: 3, selected: 0 });
  });

  test("chooses by tool, project and date, or all of them", () => {
    state.chats.upsert([
      chat(1), chat(2, { source: "codex" }), chat(3, { project: "/work/clinic" }), chat(4, { endedAt: 9_000, project: undefined }),
    ], 1);
    expect(state.chats.choose({ source: "codex" }, "selected")).toBe(1);
    expect(state.chats.choose({ project: "/work/clinic" }, "selected")).toBe(1);
    expect(state.chats.choose({ project: null }, "selected")).toBe(1);
    expect(state.chats.totals()).toMatchObject({ selected: 3, selectedBytes: 300 });
    expect(state.chats.choose({}, null)).toBe(4);
    expect(state.chats.choose({ since: 9_000 }, "selected")).toBe(1);
    expect(state.chats.choose({}, "selected")).toBe(4);
  });

  test("a project that is left out can't be chosen by accident, even with choose all", () => {
    state.chats.upsert([chat(1), chat(2, { project: "/work/employer" }), chat(3, { project: "/work/employer" })], 1);
    state.chats.choose({}, "selected");
    state.chats.queueSelected();
    state.chats.setSaveState(key(2), "failed", { failureCode: "storage" });
    state.chats.leaveOutProject("/work/employer", true);
    expect(state.chats.get(key(3))).toMatchObject({ status: "found" });
    expect(state.chats.get(key(3))?.choice).toBeUndefined();
    expect(state.chats.choose({}, "selected")).toBe(0);
    expect(state.chats.choose({ chatKeys: [key(3)] }, "selected")).toBe(0);
    // Chats that turn up later in the same project are left out too.
    state.chats.upsert([chat(4, { project: "/work/employer" })], 2);
    expect(state.chats.choose({}, "selected")).toBe(0);
    state.chats.leaveOutProject("/work/employer", false);
    expect(state.chats.choose({}, "selected")).toBe(3);
  });

  test("a chat is offered once, however it was saved", () => {
    state.chats.upsert([chat(1), chat(2), chat(3)], 1);
    state.chats.choose({}, "selected");
    saved(1, "imported_transcript");
    saved(2, "provider_exchange");
    expect(state.chats.get(key(1))?.status).toBe("saved");
    expect(state.chats.get(key(2))?.status).toBe("recorded");
    expect(state.chats.totals()).toMatchObject({ recorded: 1, saved: 1, selected: 1 });
    expect(state.chats.projectsOf(["trace-1-imported_transcript", "gone"])).toEqual(new Map([["trace-1-imported_transcript", "/work/bakery"]]));
    expect(state.chats.queueSelected()).toBe(1);
    // Looking again, or a file that has grown, doesn't bring them back.
    state.chats.upsert([chat(1, { sizeBytes: 900 }), chat(2, { fileModifiedAt: 5_000 })], 2);
    expect(state.chats.choose({}, "selected")).toBe(0);
  });

  test("an import that stopped half way isn't counted as saved", () => {
    state.chats.upsert([chat(1)], 1);
    state.recordObserved("half", "2026-11-02T09:00:00.000Z", { chatKey: key(1), provenance: "imported_transcript" });
    state.recordEncrypted("half", "a".repeat(64), "c".repeat(64));
    expect(state.chats.get(key(1))?.status).toBe("found");
    expect(state.chats.unfinishedImports(key(1))).toEqual([{ ciphertextHash: "c".repeat(64), traceId: "half" }]);
    state.chats.forgetUnfinishedImport("half");
    expect(state.chats.unfinishedImports(key(1))).toEqual([]);
  });

  test("a check is thrown away once the chat or the words change", () => {
    const check = { messageCount: 4, removed: { EMAIL: 2 }, warnings: ["many_removed"] };
    state.chats.upsert([chat(1), chat(2)], 1);
    state.chats.choose({}, "selected");
    state.chats.recordCheck(key(1), check);
    state.chats.recordCheck(key(2), check);
    expect(state.chats.totals()).toMatchObject({ flagged: 2, selectedChecked: 2 });
    expect(state.chats.removedFromSelected()).toEqual({ EMAIL: 4 });
    state.chats.upsert([chat(1), chat(2, { sizeBytes: 101 })], 2);
    expect(state.chats.get(key(1))?.status).toBe("checked");
    expect(state.chats.get(key(2))?.status).toBe("found");
    state.chats.addWord("Northwind", key(2));
    expect(state.chats.get(key(1))?.status).toBe("checked");
    state.chats.addWord("Northwind");
    expect(state.chats.get(key(1))?.status).toBe("found");
    expect(state.chats.words()).toEqual(["Northwind"]);
  });

  test("the queue survives a restart, stopping and trying again", () => {
    state.chats.upsert([chat(1), chat(2), chat(3)], 1);
    state.chats.choose({}, "selected");
    expect(state.chats.queueSelected()).toBe(3);
    expect(state.chats.nextQueued(2).map(({ chatKey }) => chatKey)).toEqual([key(3), key(2)]);
    state.chats.setSaveState(key(3), "saving");
    state.chats.requeueInterrupted();
    expect(state.chats.totals().queued).toBe(3);
    state.chats.setSaveState(key(3), "failed", { failureCode: "gone" });
    expect(state.chats.stopQueue()).toBe(2);
    expect(state.chats.totals()).toMatchObject({ failed: 1, queued: 0, selected: 2 });
    expect(state.chats.retryFailed()).toBe(1);
  });

  test("forgets a chat whose file has gone, but keeps one that is waiting to be saved", () => {
    state.chats.upsert([chat(1), chat(2)], 1);
    state.chats.choose({ chatKeys: [key(1)] }, "selected");
    state.chats.queueSelected();
    expect(state.chats.removeMissing("claude-code", 5)).toBe(1);
    expect(state.chats.get(key(1))?.status).toBe("queued");
    expect(state.chats.get(key(2))).toBeUndefined();
  });
});
