import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import {
  agentInstructionsSetting,
  parseAgentInstructionsSetting,
  readTraicerConfig,
  saveAgentInstructionsSetting,
} from "../src/config";

describe("agent instructions setting", () => {
  test("defaults to on-request, saves a change and keeps the rest of the file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "traicer-privacy-"));
    const path = join(directory, "traicer.config.json");
    await writeFile(path, JSON.stringify({ device: { id: "device" }, schema: "traicer.config/2" }));
    expect(agentInstructionsSetting(await readTraicerConfig(directory))).toBe("on-request");

    await saveAgentInstructionsSetting(directory, "never");
    expect(agentInstructionsSetting(await readTraicerConfig(directory))).toBe("never");
    expect(JSON.parse(await readFile(path, "utf8")).device).toEqual({ id: "device" });
  });

  test("rejects a value it does not know instead of falling back", () => {
    expect(() => parseAgentInstructionsSetting("always")).toThrow("on-request, never");
  });
});
