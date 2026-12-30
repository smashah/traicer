import type { Transform } from "node:stream";
import { createInflateRaw } from "node:zlib";

import { ChatProblem } from "./problem";

export interface RandomAccess {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly size: () => number;
}

export interface ZipEntry {
  readonly compressedBytes: number;
  readonly isStored: boolean;
  readonly name: string;
  readonly offset: number;
  readonly sizeBytes: number;
}

const END = 0x06054b50;
const END_64_LOCATOR = 0x07064b50;
const END_64 = 0x06064b50;
const DIRECTORY_ENTRY = 0x02014b50;
const FILE_ENTRY = 0x04034b50;
const MAX_END_SEARCH = 65_557;
const MAX_DIRECTORY_BYTES = 128 * 1024 * 1024;
const MAX_ENTRIES = 500_000;
const READ_BYTES = 256 * 1024;

// A chat export is text, which shrinks about ten times. A file made to fill the
// disk or memory shrinks a thousand times.
const MAX_GROWTH = 120;
const GROWTH_ALLOWANCE = 32 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 6 * 1024 * 1024 * 1024;

const reject = (): never => {
  throw new ChatProblem("not_an_export");
};

const isSafeName = (name: string): boolean =>
  name.length > 0 && name.length < 1024 && !name.startsWith("/") && !/^[a-z]:/i.test(name)
  && !name.includes("\\") && !name.includes("\0") && !name.split("/").includes("..");

/** Reads the list at the end of a ZIP. Nothing is ever written using a name from it. */
export const listZip = async (file: RandomAccess): Promise<readonly ZipEntry[]> => {
  const size = file.size();
  const searched = Math.min(size, MAX_END_SEARCH);
  if (searched < 22) return reject();
  const tail = await file.read(size - searched, searched);
  let end = -1;
  for (let position = tail.length - 22; position >= 0; position -= 1) {
    if (tail.readUInt32LE(position) === END) {
      end = position;
      break;
    }
  }
  if (end < 0) return reject();
  let entries = tail.readUInt16LE(end + 10);
  let directoryBytes = tail.readUInt32LE(end + 12);
  let directoryOffset = tail.readUInt32LE(end + 16);
  if (entries === 0xffff || directoryBytes === 0xffffffff || directoryOffset === 0xffffffff) {
    const locator = end - 20;
    if (locator < 0 || tail.readUInt32LE(locator) !== END_64_LOCATOR) return reject();
    const position = Number(tail.readBigUInt64LE(locator + 8));
    if (!Number.isSafeInteger(position) || position + 56 > size) return reject();
    const large = await file.read(position, 56);
    if (large.readUInt32LE(0) !== END_64) return reject();
    entries = Number(large.readBigUInt64LE(32));
    directoryBytes = Number(large.readBigUInt64LE(40));
    directoryOffset = Number(large.readBigUInt64LE(48));
  }
  if (
    entries > MAX_ENTRIES || directoryBytes > MAX_DIRECTORY_BYTES
    || !Number.isSafeInteger(directoryOffset) || directoryOffset + directoryBytes > size
  ) return reject();

  const directory = await file.read(directoryOffset, directoryBytes);
  const found: ZipEntry[] = [];
  let position = 0;
  for (let index = 0; index < entries; index += 1) {
    if (position + 46 > directory.length || directory.readUInt32LE(position) !== DIRECTORY_ENTRY) return reject();
    const flags = directory.readUInt16LE(position + 8);
    const method = directory.readUInt16LE(position + 10);
    let compressedBytes = directory.readUInt32LE(position + 20);
    let sizeBytes = directory.readUInt32LE(position + 24);
    const nameLength = directory.readUInt16LE(position + 28);
    const extraLength = directory.readUInt16LE(position + 30);
    const commentLength = directory.readUInt16LE(position + 32);
    let offset = directory.readUInt32LE(position + 42);
    const extraStart = position + 46 + nameLength;
    if (extraStart + extraLength + commentLength > directory.length) return reject();
    const name = directory.subarray(position + 46, extraStart).toString("utf8");
    for (let extra = extraStart; extra + 4 <= extraStart + extraLength;) {
      const kind = directory.readUInt16LE(extra);
      const length = directory.readUInt16LE(extra + 2);
      if (kind === 1) {
        let field = extra + 4;
        const next = (): number => {
          if (field + 8 > extra + 4 + length || field + 8 > directory.length) return reject();
          const value = Number(directory.readBigUInt64LE(field));
          field += 8;
          return value;
        };
        if (sizeBytes === 0xffffffff) sizeBytes = next();
        if (compressedBytes === 0xffffffff) compressedBytes = next();
        if (offset === 0xffffffff) offset = next();
      }
      extra += 4 + length;
    }
    position = extraStart + extraLength + commentLength;
    const isEncrypted = (flags & 1) === 1;
    if (!isSafeName(name)) return reject();
    if (name.endsWith("/") || isEncrypted || (method !== 0 && method !== 8)) continue;
    if (!Number.isSafeInteger(offset) || offset + compressedBytes > size) return reject();
    found.push({ compressedBytes, isStored: method === 0, name, offset, sizeBytes });
  }
  return found;
};

/** Unpacks one file from a ZIP, stopping as soon as it grows more than a real one would. */
export async function* unzip(file: RandomAccess, entry: ZipEntry): AsyncGenerator<Buffer> {
  const header = await file.read(entry.offset, 30);
  if (header.readUInt32LE(0) !== FILE_ENTRY) reject();
  const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (start + entry.compressedBytes > file.size()) reject();
  const limit = Math.min(MAX_UNPACKED_BYTES, GROWTH_ALLOWANCE + entry.compressedBytes * MAX_GROWTH);

  async function* packed(): AsyncGenerator<Buffer> {
    for (let done = 0; done < entry.compressedBytes;) {
      const length = Math.min(READ_BYTES, entry.compressedBytes - done);
      yield await file.read(start + done, length);
      done += length;
    }
  }
  if (entry.isStored) {
    yield* packed();
    return;
  }

  const inflate = createInflateRaw() as unknown as Transform;
  let failure: unknown;
  const feed = (async () => {
    try {
      for await (const chunk of packed()) {
        if (inflate.destroyed) return;
        if (!inflate.write(chunk)) await new Promise<void>((settle) => {
          const done = () => {
            inflate.off("drain", done);
            inflate.off("close", done);
            settle();
          };
          inflate.once("drain", done);
          inflate.once("close", done);
        });
      }
      inflate.end();
    } catch (error) {
      failure = error;
      inflate.destroy();
    }
  })();
  let total = 0;
  try {
    for await (const chunk of inflate as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > limit) throw new ChatProblem("too_big");
      yield chunk;
    }
  } catch (error) {
    throw error instanceof ChatProblem ? error : new ChatProblem("not_an_export");
  } finally {
    inflate.destroy();
    await feed;
  }
  if (failure) throw failure;
}
