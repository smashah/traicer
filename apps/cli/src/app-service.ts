import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { assets } from "@traice/app-ui/assets";
import { startLocalApp } from "@traice/local-app";
import { openInBrowser } from "@traice/local-app/open-browser";

import { cleanEnvironment, createFileHost } from "./app-host";

const DESCRIPTOR = ".app.json";
const DESCRIPTOR_SCHEMA = "traicer.app/1";
const START_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 10_000;
// An open window asks for news every few seconds, so this only counts from when the last one closed.
const CLOSE_AFTER_IDLE_MS = 60 * 60_000;
const IDLE_CHECK_MS = 60_000;

interface AppDescriptor {
  readonly pid: number;
  readonly port: number;
  readonly schema: typeof DESCRIPTOR_SCHEMA;
  /** Lets this command ask the app for a window. Only the owner can read this file. */
  readonly secret: string;
}

const descriptorPath = (directory: string): string => resolve(directory, DESCRIPTOR);

const readDescriptor = async (directory: string): Promise<AppDescriptor | undefined> => {
  const path = descriptorPath(directory);
  try {
    const details = await lstat(path);
    if (!details.isFile() || (process.platform !== "win32" && (details.mode & 0o077) !== 0)) return undefined;
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<AppDescriptor>;
    const { pid, port, schema, secret } = value;
    return schema === DESCRIPTOR_SCHEMA && typeof secret === "string"
      && Number.isInteger(pid) && Number.isInteger(port) && port! > 0 && port! <= 65_535
      ? { pid: pid!, port: port!, schema, secret }
      : undefined;
  } catch {
    return undefined;
  }
};

const ask = async (descriptor: AppDescriptor, path: "/api/close" | "/api/open"): Promise<Record<string, unknown> | undefined> => {
  const response = await fetch(`http://127.0.0.1:${descriptor.port}${path}`, {
    headers: { authorization: `Bearer ${descriptor.secret}` },
    method: "POST",
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
  if (!response?.ok) return undefined;
  return await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
};

/** The app itself, in its own process. The window can close and open again while it keeps saving. */
export const serveApp = async (options: {
  readonly cliPath: string;
  readonly directory: string;
  readonly marketplaceApiBaseUrl: string;
  readonly version: string;
}): Promise<void> => {
  const { directory } = options;
  await mkdir(directory, { mode: 0o700, recursive: true });
  let isClosing = false;
  const close = async (): Promise<void> => {
    if (isClosing) return;
    isClosing = true;
    const current = await readDescriptor(directory);
    if (current?.pid === process.pid) await rm(descriptorPath(directory), { force: true });
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  const app = startLocalApp({
    assets,
    directory,
    host: createFileHost(options),
    onQuit: () => void close(),
    version: options.version,
  });
  const descriptor: AppDescriptor = {
    pid: process.pid,
    port: app.port,
    schema: DESCRIPTOR_SCHEMA,
    secret: app.openerSecret,
  };
  const temporary = `${descriptorPath(directory)}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(descriptor), { flag: "w", mode: 0o600 });
  await rename(temporary, descriptorPath(directory));
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
  setInterval(() => {
    const usedAt = app.isIdleSince();
    if (usedAt !== undefined && Date.now() - usedAt > CLOSE_AFTER_IDLE_MS) void close();
  }, IDLE_CHECK_MS);
  console.log("ready");
};

const startInBackground = async (cliPath: string, args: readonly string[]): Promise<void> => {
  const child = Bun.spawn([process.execPath, cliPath, "__app", ...args], {
    cwd: dirname(cliPath),
    env: cleanEnvironment(process.env),
    // Its own group, so closing the terminal doesn't close the app.
    detached: true,
    stderr: "ignore",
    stdin: "ignore",
    stdout: "pipe",
  });
  const reader = child.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isReady = await Promise.race([
    reader.read().then(({ value }) => value !== undefined && new TextDecoder().decode(value).includes("ready")),
    new Promise<boolean>((settle) => {
      timer = setTimeout(() => settle(false), START_TIMEOUT_MS);
    }),
  ]);
  // Left running, it would keep this command open for the whole wait.
  clearTimeout(timer);
  await reader.cancel().catch(() => undefined);
  if (!isReady) {
    child.kill();
    throw new Error("Traicer couldn't start its app. Try again, or run `traicer --help` for the commands.");
  }
  child.unref();
};

/** `traicer` and `traicer open`: starts the app if it isn't running, then shows it. */
export const openApp = async (options: {
  readonly cliPath: string;
  readonly directory: string;
  readonly forward: readonly string[];
  readonly openWindow: boolean;
  readonly version: string;
}): Promise<void> => {
  const { directory } = options;
  let descriptor = await readDescriptor(directory);
  let answer = descriptor ? await ask(descriptor, "/api/open") : undefined;
  if (descriptor && answer && answer.version !== options.version) {
    // An older app was left running after an update.
    await closeApp(directory);
    answer = undefined;
  }
  if (!answer) {
    await startInBackground(options.cliPath, options.forward);
    descriptor = await readDescriptor(directory);
    answer = descriptor ? await ask(descriptor, "/api/open") : undefined;
  }
  const url = answer?.url;
  if (typeof url !== "string") throw new Error("Traicer's app started but didn't answer. Run `traicer open` again.");
  if (options.openWindow) {
    openInBrowser(url);
    console.log("Traicer is open in your browser. If it isn't, open this address within a minute:");
  } else console.log("Open this address on this computer within a minute:");
  console.log(`  ${url}`);
};

/** Closes the app if it's running. Says whether it was. */
export const closeApp = async (directory: string): Promise<boolean> => {
  const descriptor = await readDescriptor(directory);
  if (!descriptor || !await ask(descriptor, "/api/close")) {
    await rm(descriptorPath(directory), { force: true });
    return false;
  }
  const deadline = Date.now() + CLOSE_TIMEOUT_MS;
  while (Date.now() < deadline && (await readDescriptor(directory))?.pid === descriptor.pid) await Bun.sleep(50);
  return true;
};
