import { describe, expect, test } from "bun:test";

import { proxyCommand, recordingCommand, scopeFrom } from "../src/recording-command";

const route = { gatewayBaseUrl: "http://127.0.0.1:5000", token: "tok" };

describe("the command to copy for recording a tool", () => {
  test("sends each tool's calls through this computer", () => {
    expect(recordingCommand("claude-code", route, "darwin"))
      .toBe("ANTHROPIC_BASE_URL='http://127.0.0.1:5000/anthropic/tok' claude");
    expect(recordingCommand("codex", route, "linux"))
      .toBe(`codex -c 'openai_base_url="http://127.0.0.1:5000/openai/tok/v1"'`);
    expect(recordingCommand("claude-code", route, "win32"))
      .toBe("$env:ANTHROPIC_BASE_URL='http://127.0.0.1:5000/anthropic/tok'; claude");
  });

  test("sends any other tool through the proxy", () => {
    expect(proxyCommand("http://traicer:cap@127.0.0.1:6000", "darwin")).toBe("HTTPS_PROXY='http://traicer:cap@127.0.0.1:6000' your-tool");
  });

  test("reaches the tool in one piece through a real shell", async () => {
    if (process.platform === "win32") return;
    const command = recordingCommand("opencode", route).replace(/ opencode$/, " printenv OPENCODE_CONFIG_CONTENT");
    const output = await new Response(Bun.spawn(["sh", "-c", command], { stdout: "pipe" }).stdout).text();
    expect(JSON.parse(output).provider.anthropic.options.baseURL).toBe("http://127.0.0.1:5000/anthropic/tok");
  });

  test("names this computer's recordings without giving anything away", () => {
    const scope = scopeFrom("a-secret");
    expect(scope).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(scopeFrom("a-secret")).toBe(scope);
    expect(scopeFrom("another")).not.toBe(scope);
  });
});
