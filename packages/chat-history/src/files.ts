import { constants, type Dirent } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { Transform } from "node:stream";
import { createZstdDecompress } from "node:zlib";

import { ChatProblem } from "./problem";

const READ_BYTES = 256 * 1024;
const HEAD_BYTES = 64 * 1024;
const MAX_HEAD_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 128 * 1024;
const NEW_LINE = 0x0a;
/** One line holds one message. Anything longer isn't a chat a person could have had. */
const MAX_LINE_BYTES = 96 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024 * 1024;

const isMissing = (error: unknown): boolean =>
  error !== null && typeof error === "object" && "code" in error
  && (error.code === "ENOENT" || error.code === "ENOTDIR");

export const isInside = (root: string, path: string): boolean => {
  const inside = relative(root, path);
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
};

/** The folder's real address, or nothing when the tool isn't installed. */
export const realFolder = async (path: string): Promise<string | undefined> => {
  try {
    const real = await realpath(path);
    return (await lstat(real)).isDirectory() ? real : undefined;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
};

/** Lists a folder. Links are left out, so a scan can't be led somewhere else. */
export const listFolder = async (path: string): Promise<readonly Dirent[]> => {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((entry) => !entry.isSymbolicLink());
  } catch (error) {
    if (isMissing(error)) return [];
    // One folder the person can't read shouldn't end the whole search.
    if (error !== null && typeof error === "object" && "code" in error && (error.code === "EACCES" || error.code === "EPERM")) return [];
    throw error;
  }
};

export interface OpenedFile {
  readonly handle: FileHandle;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

/**
 * Opens a tool's file to read, and nothing else. The real path has to be inside
 * the folder it was found in, and a link in the last step is refused.
 */
export const openInside = async (root: string, path: string): Promise<OpenedFile> => {
  let handle: FileHandle | undefined;
  try {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(path)]);
    if (!isInside(realRoot, realFile)) throw new ChatProblem("unsafe_file");
    // Windows has no O_NOFOLLOW; there the real path check above is the guard.
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const details = await handle.stat();
    if (!details.isFile()) throw new ChatProblem("unsafe_file");
    if (details.size > MAX_FILE_BYTES) throw new ChatProblem("too_big");
    return { handle, modifiedAt: Math.trunc(details.mtimeMs), sizeBytes: details.size };
  } catch (error) {
    await handle?.close();
    if (error instanceof ChatProblem) throw error;
    if (isMissing(error)) throw new ChatProblem("gone");
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ELOOP") {
      throw new ChatProblem("unsafe_file");
    }
    throw new ChatProblem("unreadable");
  }
};

const readRange = async (handle: FileHandle, start: number, length: number): Promise<Buffer> => {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
};

async function* fileBytes(handle: FileHandle): AsyncGenerator<Buffer> {
  let position = 0;
  for (;;) {
    const chunk = await readRange(handle, position, READ_BYTES);
    if (chunk.length === 0) return;
    position += chunk.length;
    yield chunk;
  }
}

/**
 * Sends bytes through an unpacker and gives back what comes out. Stopping early,
 * which is what happens to a file that grows too much, has to let go of both ends.
 */
export async function* unpack(chunks: AsyncIterable<Buffer>, unpacker: Transform): AsyncGenerator<Buffer> {
  let failure: unknown;
  let hasStopped = false;
  let letGo = (): void => undefined;
  const feed = (async () => {
    try {
      for await (const chunk of chunks) {
        if (hasStopped) return;
        if (!unpacker.write(chunk)) {
          await new Promise<void>((settle) => {
            letGo = settle;
            unpacker.once("drain", settle);
          });
        }
      }
      if (!hasStopped) unpacker.end();
    } catch (error) {
      failure = error;
      unpacker.destroy(error instanceof Error ? error : new Error("The file couldn't be read"));
    }
  })();
  try {
    yield* unpacker as AsyncIterable<Buffer>;
  } finally {
    hasStopped = true;
    letGo();
    unpacker.destroy();
    await feed;
  }
  if (failure) throw failure;
}

/** Codex squeezes chats it has archived. This opens them a piece at a time. */
async function* unsqueezedBytes(handle: FileHandle): AsyncGenerator<Buffer> {
  let total = 0;
  for await (const chunk of unpack(fileBytes(handle), createZstdDecompress() as unknown as Transform)) {
    total += chunk.length;
    if (total > MAX_FILE_BYTES) throw new ChatProblem("too_big");
    yield chunk;
  }
}

export const isSqueezed = (path: string): boolean => path.endsWith(".zst");

const contentBytes = (path: string, handle: FileHandle): AsyncGenerator<Buffer> =>
  isSqueezed(path) ? unsqueezedBytes(handle) : fileBytes(handle);

/** Splits bytes into lines without ever holding more than one line. */
async function* splitLines(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let waiting: Buffer[] = [];
  let waitingBytes = 0;
  for await (const chunk of chunks) {
    let start = 0;
    for (let end = chunk.indexOf(NEW_LINE, start); end >= 0; end = chunk.indexOf(NEW_LINE, start)) {
      const piece = chunk.subarray(start, end);
      yield waiting.length > 0 ? Buffer.concat([...waiting, piece]) : piece;
      waiting = [];
      waitingBytes = 0;
      start = end + 1;
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      waiting.push(rest);
      waitingBytes += rest.length;
      if (waitingBytes > MAX_LINE_BYTES) throw new ChatProblem("too_big");
    }
  }
  if (waitingBytes > 0) yield Buffer.concat(waiting);
}

export type JsonRecord = Readonly<Record<string, unknown>>;

export const asRecord = (value: unknown): JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};

export const asText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export const asCount = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;

export const asTime = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Some tools write seconds and some write milliseconds.
    return Math.trunc(value < 100_000_000_000 ? value * 1000 : value);
  }
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : undefined;
};

/** A half-written or damaged line is skipped, as the tools themselves do. */
export const parseLine = (line: Buffer): JsonRecord | undefined => {
  if (line.length < 2) return undefined;
  try {
    const value = asRecord(JSON.parse(line.toString("utf8")));
    return Object.keys(value).length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
};

const PAUSE_AFTER_MS = 12;

/** Lets other work in this process run every few milliseconds during a long read. */
export const createPause = (): (() => Promise<void> | void) => {
  let last = performance.now();
  return () => {
    if (performance.now() - last < PAUSE_AFTER_MS) return;
    return new Promise((settle) => {
      setImmediate(() => {
        last = performance.now();
        settle();
      });
    });
  };
};

/** Reads a whole chat file, one record at a time. */
export async function* readRecords(
  root: string,
  path: string,
  skip?: (line: Buffer) => boolean
): AsyncGenerator<JsonRecord> {
  const { handle } = await openInside(root, path);
  const pause = createPause();
  try {
    for await (const line of splitLines(contentBytes(path, handle))) {
      if (skip?.(line)) continue;
      const value = parseLine(line);
      if (value) yield value;
      await pause();
    }
  } catch (error) {
    throw error instanceof ChatProblem ? error : new ChatProblem("unreadable");
  } finally {
    await handle.close();
  }
}

export interface FileEnds {
  readonly first: readonly JsonRecord[];
  readonly isWholeFile: boolean;
  readonly last: readonly JsonRecord[];
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

const records = (bytes: Buffer, { from, to }: { readonly from: number; readonly to: number }): JsonRecord[] => {
  const found: JsonRecord[] = [];
  let start = from;
  while (start < to) {
    const end = bytes.indexOf(NEW_LINE, start);
    const stop = end < 0 || end > to ? to : end;
    const value = parseLine(bytes.subarray(start, stop));
    if (value) found.push(value);
    start = stop + 1;
  }
  return found;
};

/**
 * Reads just the start and the end of a chat, which is enough to list it. A
 * folder can hold gigabytes, so the middle is only read when the chat is checked.
 */
export const readEnds = async (
  root: string,
  path: string,
  hasEnough: (first: readonly JsonRecord[]) => boolean,
  /** True when the start already says the rest isn't needed. */
  isUnwanted: (first: readonly JsonRecord[]) => boolean = () => false
): Promise<FileEnds> => {
  const { handle, modifiedAt, sizeBytes } = await openInside(root, path);
  try {
    if (isSqueezed(path)) {
      const kept: Buffer[] = [];
      let head = Buffer.alloc(0);
      let first: JsonRecord[] = [];
      let total = 0;
      const pause = createPause();
      for await (const chunk of unsqueezedBytes(handle)) {
        total += chunk.length;
        if (first.length === 0 || (!hasEnough(first) && head.length < MAX_HEAD_BYTES)) {
          head = Buffer.concat([head, chunk]);
          first = records(head, { from: 0, to: head.lastIndexOf(NEW_LINE) });
          if (hasEnough(first) && isUnwanted(first)) {
            return { first, isWholeFile: false, last: first, modifiedAt, sizeBytes };
          }
        }
        kept.push(chunk);
        while (kept.length > 1 && kept.reduce((sum, piece) => sum + piece.length, 0) - kept[0]!.length > TAIL_BYTES) {
          kept.shift();
        }
        await pause();
      }
      const tail = Buffer.concat(kept);
      const from = total > tail.length ? tail.indexOf(NEW_LINE) + 1 : 0;
      return { first, isWholeFile: total <= head.length, last: records(tail, { from, to: tail.length }), modifiedAt, sizeBytes };
    }
    let headBytes = HEAD_BYTES;
    let first: JsonRecord[] = [];
    for (;;) {
      const head = await readRange(handle, 0, Math.min(headBytes, sizeBytes));
      const isAll = head.length >= sizeBytes;
      first = records(head, { from: 0, to: isAll ? head.length : head.lastIndexOf(NEW_LINE) });
      if (isAll) return { first, isWholeFile: true, last: first, modifiedAt, sizeBytes };
      if (hasEnough(first) || headBytes >= MAX_HEAD_BYTES) break;
      headBytes *= 4;
    }
    const tailBytes = Math.min(TAIL_BYTES, sizeBytes);
    const tail = await readRange(handle, sizeBytes - tailBytes, tailBytes);
    return {
      first,
      isWholeFile: false,
      last: records(tail, { from: tail.indexOf(NEW_LINE) + 1, to: tail.length }),
      modifiedAt,
      sizeBytes,
    };
  } catch (error) {
    throw error instanceof ChatProblem ? error : new ChatProblem("unreadable");
  } finally {
    await handle.close();
  }
};

/** Reads one small JSON file whole. */
export const readJson = async (root: string, path: string, maximumBytes: number): Promise<JsonRecord> => {
  const { handle, sizeBytes } = await openInside(root, path);
  try {
    if (sizeBytes > maximumBytes) throw new ChatProblem("too_big");
    return parseLine(await readRange(handle, 0, sizeBytes)) ?? {};
  } finally {
    await handle.close();
  }
};
