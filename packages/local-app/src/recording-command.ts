import { createHash } from "node:crypto";

export const RECORDED_TOOLS = ["claude-code", "codex", "opencode"] as const;
export type RecordedTool = (typeof RECORDED_TOOLS)[number];

/** Keeps a value in one piece in a terminal, whatever is in it. */
const quote = (value: string, system: NodeJS.Platform): string =>
  system === "win32" ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;

/**
 * What to type to record a tool when the `traicer` command isn't installed. It
 * sends the tool's own calls through the recorder on this computer.
 */
export const recordingCommand = (
  tool: RecordedTool,
  route: { readonly gatewayBaseUrl: string; readonly token: string },
  system: NodeJS.Platform = process.platform
): string => {
  const anthropic = `${route.gatewayBaseUrl}/anthropic/${route.token}`;
  const openai = `${route.gatewayBaseUrl}/openai/${route.token}/v1`;
  const withValue = (name: string, value: string, command: string): string =>
    system === "win32" ? `$env:${name}=${quote(value, system)}; ${command}` : `${name}=${quote(value, system)} ${command}`;
  if (tool === "claude-code") return withValue("ANTHROPIC_BASE_URL", anthropic, "claude");
  if (tool === "codex") return `codex -c ${quote(`openai_base_url="${openai}"`, system)}`;
  return withValue("OPENCODE_CONFIG_CONTENT", JSON.stringify({
    provider: {
      anthropic: { options: { baseURL: anthropic } },
      openai: { options: { baseURL: openai } },
    },
  }), "opencode");
};

/** For any other tool. It needs Traicer's certificate to be trusted, and a tool that follows this setting. */
export const proxyCommand = (proxyUrl: string, system: NodeJS.Platform = process.platform): string =>
  system === "win32"
    ? `$env:HTTPS_PROXY=${quote(proxyUrl, system)}; your-tool`
    : `HTTPS_PROXY=${quote(proxyUrl, system)} your-tool`;

/** One lasting name for everything recorded from this computer's desktop app. It says nothing about the computer. */
export const scopeFrom = (vaultKey: string): string => {
  const hex = createHash("sha256").update(`traicer.desktop-scope/1\n${vaultKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
