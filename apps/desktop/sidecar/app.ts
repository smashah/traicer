import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { assets } from "@traice/app-ui/assets";
import { startLocalApp } from "@traice/local-app";
import { openInBrowser } from "@traice/local-app/open-browser";

import { createDesktopHost } from "./host";
import { connectNative, type NativeEvent } from "./native";
import { createRecorderProcess } from "./recorder";
import { createDesktopSettings } from "./settings";

/** The same app the `traicer` command opens, shown in the desktop app's own window. */
export const runApp = async (options: { readonly directory: string; readonly version: string }): Promise<void> => {
  const { directory, version } = options;
  await mkdir(directory, { mode: 0o700, recursive: true });
  process.env.TRAICER_PLAINTEXT_CACHE_DIRECTORY ??= resolve(directory, "cache", "decrypted");
  let handle: (event: NativeEvent) => void = () => undefined;
  const native = connectNative({
    input: Bun.stdin.stream(),
    onEvent: (event) => handle(event),
    write: (line) => process.stdout.write(`${line}\n`),
  });
  const settings = createDesktopSettings(native);
  const recorder = createRecorderProcess({
    certificates: () => native.ask("certificates"),
    // Compiled, this program is its own command. While developing, Bun runs it from its file.
    command: [process.execPath, ...(Bun.main.startsWith("/$bunfs/") || /^[A-Z]:[\\/]~BUN/i.test(Bun.main) ? [] : [Bun.main]), "recorder"],
    computer: settings.load,
    directory,
  });
  const app = startLocalApp({
    assets,
    directory,
    host: createDesktopHost({ native, openInBrowser, recorder, settings }),
    onStorageReturn: () => process.stdout.write(`${JSON.stringify({ event: "storage-return" })}\n`),
    version,
  });

  const control = async (path: string, body: object): Promise<void> => {
    const connection = await recorder.connection();
    if (!connection) return;
    await fetch(`${connection.controlBaseUrl}${path}`, {
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${connection.controlToken}`, "content-type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(5_000),
    });
  };
  let isClosing = false;
  const close = async (): Promise<void> => {
    if (isClosing) return;
    isClosing = true;
    await Promise.allSettled([recorder.stop(), app.close()]);
    process.exit(0);
  };
  handle = (event) => {
    if (event === "quit") void close();
    else if (event === "pause") void control("/v1/control/pause", { reason: "user", scope: "all" }).catch(() => undefined);
    else void control("/v1/control/resume", {}).catch(() => undefined);
  };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());

  process.stdout.write(`${JSON.stringify({ event: "ready", url: app.windowUrl() })}\n`);
  // Recording carries on after a restart, as it did in earlier versions.
  if (await settings.load().catch(() => undefined)) await recorder.start().catch(() => undefined);
};
