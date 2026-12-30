import { createPause } from "./files";
import { ChatProblem } from "./problem";

const MAX_ITEM_BYTES = 96 * 1024 * 1024;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_LIST = 0x5b;
const CLOSE_LIST = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const COMMA = 0x2c;

const isSpace = (byte: number): boolean => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/**
 * Takes a JSON list apart, one item at a time. An export is one list holding
 * every chat a person ever had, often hundreds of megabytes, so it's never
 * parsed whole. A single object counts as a list of one.
 */
export async function* jsonItems(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const pause = createPause();
  let started = false;
  let isList = false;
  let depth = 0;
  let inText = false;
  let escaped = false;
  let isDone = false;
  let waiting: Buffer[] = [];
  let waitingBytes = 0;

  for await (const chunk of chunks) {
    let itemStart = depth > 0 ? 0 : -1;
    for (let index = 0; index < chunk.length; index += 1) {
      const byte = chunk[index]!;
      if (inText) {
        if (escaped) escaped = false;
        else if (byte === BACKSLASH) escaped = true;
        else if (byte === QUOTE) inText = false;
        continue;
      }
      if (depth > 0) {
        if (byte === QUOTE) inText = true;
        else if (byte === OPEN_OBJECT || byte === OPEN_LIST) depth += 1;
        else if (byte === CLOSE_OBJECT || byte === CLOSE_LIST) {
          depth -= 1;
          if (depth === 0) {
            const piece = chunk.subarray(itemStart, index + 1);
            yield waiting.length > 0 ? Buffer.concat([...waiting, piece]) : Buffer.from(piece);
            waiting = [];
            waitingBytes = 0;
            itemStart = -1;
            if (!isList) isDone = true;
          }
        }
        continue;
      }
      if (isSpace(byte)) continue;
      // A byte order mark some tools write at the start.
      if (!started && (byte === 0xef || byte === 0xbb || byte === 0xbf)) continue;
      if (isDone) throw new ChatProblem("not_an_export");
      if (!started) {
        started = true;
        if (byte === OPEN_LIST) {
          isList = true;
          continue;
        }
        if (byte !== OPEN_OBJECT) throw new ChatProblem("not_an_export");
      }
      if (byte === OPEN_OBJECT) {
        depth = 1;
        itemStart = index;
      } else if (byte === CLOSE_LIST && isList) isDone = true;
      else if (byte !== COMMA) throw new ChatProblem("not_an_export");
    }
    if (depth > 0) {
      const rest = Buffer.from(chunk.subarray(itemStart));
      waiting.push(rest);
      waitingBytes += rest.length;
      if (waitingBytes > MAX_ITEM_BYTES) throw new ChatProblem("too_big");
    }
    await pause();
  }
  if (!isDone) throw new ChatProblem("not_an_export");
}
