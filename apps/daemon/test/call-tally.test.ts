import { describe, expect, test } from "bun:test";

import { createCallTally } from "../src/call-tally";

const at = "2026-12-28T12:00:00.000Z";

describe("call tally", () => {
  test("keeps totals and per-run counts, and clears the problem after a good call", () => {
    const tally = createCallTally(() => new Date(at));
    tally.record({ kind: "provider_rejected", status: 401 }, "run-a");
    expect(tally.total()).toEqual({
      failed: 0,
      lastProblem: { at, kind: "provider_rejected", status: 401 },
      providerRejected: 1,
      recorded: 0,
    });
    tally.record({ kind: "recorded" }, "run-b");
    expect(tally.total()).toEqual({ failed: 0, providerRejected: 1, recorded: 1 });
    expect(tally.takeRun("run-a")).toMatchObject({ providerRejected: 1, recorded: 0 });
    expect(tally.takeRun("run-a")).toEqual({ failed: 0, providerRejected: 0, recorded: 0 });
  });
});
