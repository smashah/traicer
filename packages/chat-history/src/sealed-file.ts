import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { type FileHandle, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

const BLOCK_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const SEALED_BLOCK_BYTES = BLOCK_BYTES + TAG_BYTES;

/**
 * A working copy of a file the person added. It is encrypted as it is written,
 * and the key only ever exists in memory, so nothing readable is left on disk.
 */
export interface SealedFile {
  readonly append: (bytes: Uint8Array) => Promise<void>;
  readonly discard: () => Promise<void>;
  readonly finish: () => Promise<void>;
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly size: () => number;
}

const nonceFor = (block: number): Buffer => {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(block), 4);
  return nonce;
};

export const createSealedFile = async (directory: string): Promise<SealedFile> => {
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, `${crypto.randomUUID()}.sealed`);
  const handle: FileHandle = await open(path, "wx+", 0o600);
  // One key per file and one number per block, so no pair is ever used twice.
  const key = randomBytes(32);
  let block = Buffer.alloc(BLOCK_BYTES);
  let filled = 0;
  let blocks = 0;
  let isDiscarded = false;
  let lastRead: { readonly bytes: Buffer; readonly index: number } | undefined;

  const seal = async (): Promise<void> => {
    if (filled === 0) return;
    const cipher = createCipheriv("aes-256-gcm", key, nonceFor(blocks));
    const sealed = Buffer.concat([cipher.update(block.subarray(0, filled)), cipher.final(), cipher.getAuthTag()]);
    await handle.write(sealed, 0, sealed.length, blocks * SEALED_BLOCK_BYTES);
    blocks += 1;
    filled = 0;
  };
  let total = 0;

  const openBlock = async (index: number): Promise<Buffer> => {
    if (lastRead?.index === index) return lastRead.bytes;
    const length = Math.min(BLOCK_BYTES, total - index * BLOCK_BYTES);
    const sealed = Buffer.alloc(length + TAG_BYTES);
    const { bytesRead } = await handle.read(sealed, 0, sealed.length, index * SEALED_BLOCK_BYTES);
    if (bytesRead !== sealed.length) throw new Error("A working copy is incomplete");
    const decipher = createDecipheriv("aes-256-gcm", key, nonceFor(index));
    decipher.setAuthTag(sealed.subarray(length));
    const bytes = Buffer.concat([decipher.update(sealed.subarray(0, length)), decipher.final()]);
    lastRead = { bytes, index };
    return bytes;
  };

  return {
    append: async (bytes) => {
      let offset = 0;
      while (offset < bytes.length) {
        const amount = Math.min(BLOCK_BYTES - filled, bytes.length - offset);
        block.set(bytes.subarray(offset, offset + amount), filled);
        filled += amount;
        offset += amount;
        total += amount;
        if (filled === BLOCK_BYTES) await seal();
      }
    },
    discard: async () => {
      if (isDiscarded) return;
      isDiscarded = true;
      key.fill(0);
      block.fill(0);
      lastRead?.bytes.fill(0);
      await handle.close();
      await rm(path, { force: true });
    },
    finish: async () => {
      await seal();
      block = Buffer.alloc(0);
    },
    read: async (offset, length) => {
      if (offset < 0 || length < 0 || offset + length > total) throw new Error("That part of the file doesn't exist");
      const pieces: Buffer[] = [];
      let position = offset;
      const end = offset + length;
      while (position < end) {
        const index = Math.floor(position / BLOCK_BYTES);
        const bytes = await openBlock(index);
        const start = position - index * BLOCK_BYTES;
        const piece = bytes.subarray(start, Math.min(bytes.length, start + end - position));
        pieces.push(Buffer.from(piece));
        position += piece.length;
      }
      return Buffer.concat(pieces);
    },
    size: () => total,
  };
};
