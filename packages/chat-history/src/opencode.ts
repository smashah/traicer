import { constants, Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { addContent, type ChatBuilder, createChatBuilder } from "./chat-builder";
import { chatKeyFor } from "./chat-key";
import {
  asCount,
  asRecord,
  asText,
  asTime,
  createPause,
  type JsonRecord,
  listFolder,
  readJson,
  realFolder,
} from "./files";
import { type HistoryPlace, openCodeFolders, projectFolder } from "./locations";
import { ChatProblem } from "./problem";
import type { HistoryReader, KnownChats, ScanEvent } from "./source";

const DATABASE = "opencode.db";
const SESSION_ID = /^ses_[A-Za-z0-9]{4,60}$/;
const MESSAGE_ID = /^msg_[A-Za-z0-9]{4,60}$/;
const MAX_JSON_BYTES = 64 * 1024 * 1024;

/**
 * Opens OpenCode's database without changing anything in its folder. While
 * OpenCode is open its side files exist and can be read. When they don't,
 * SQLite would create them, so the database is opened as fixed instead.
 */
const openDatabase = (path: string): Database => {
  const address = pathToFileURL(path);
  const isInUse = existsSync(`${path}-wal`) && existsSync(`${path}-shm`);
  address.search = isInUse ? "mode=ro" : "immutable=1";
  // SQLite builds differ on whether they interpret file: URIs by default.
  const database = new Database(address.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;");
  return database;
};

interface SessionRow {
  readonly directory: string | null;
  readonly id: string;
  readonly parent: string | null;
  readonly started: number;
  readonly updated: number;
}

/** The newest layout first. A database that has been upgraded can hold both. */
const LAYOUTS = [
  { messages: "session_message", parts: "session_part", session: "session_v2" },
  { messages: "message", parts: "part", session: "session" },
] as const;
type Layout = (typeof LAYOUTS)[number];

const layoutsIn = (database: Database): readonly Layout[] => {
  const tables = new Set(
    database
      .query<{ readonly name: string }, []>("select name from sqlite_master where type = 'table'")
      .all()
      .map(({ name }) => name)
  );
  return LAYOUTS.filter(({ messages, session }) => tables.has(messages) && tables.has(session));
};

const hasTable = (database: Database, name: string): boolean =>
  database.query("select 1 from sqlite_master where type = 'table' and name = ?").get(name) !== null;

const parse = (value: unknown): JsonRecord => {
  try {
    return asRecord(JSON.parse(String(value)));
  } catch {
    return {};
  }
};

const dataUrl = /^data:/;

const addPart = (builder: ChatBuilder, role: "assistant" | "user", part: JsonRecord, group: string): void => {
  switch (part.type) {
    case "text":
      // Text OpenCode adds for the model: files it read, and reminders.
      if (part.synthetic === true || part.ignored === true) return;
      builder.text(role, part.text, group);
      return;
    case "file":
      builder.leaveOut(role, String(part.mime ?? "").startsWith("image/") ? "picture" : "file", group);
      return;
    case "tool": {
      const state = asRecord(part.state);
      const id = asText(part.callID) ?? asText(part.call_id) ?? asText(part.id);
      builder.toolCall(id, part.tool ?? part.name, state.input ?? part.input, group);
      const output = state.output ?? state.content ?? state.result ?? part.output ?? state.error;
      if (output !== undefined) builder.toolResult(id, readableOutput(output));
      return;
    }
    default:
  }
};

const readableOutput = (output: unknown): unknown => {
  if (!Array.isArray(output)) return output;
  return output.map((item) => {
    const block = asRecord(item);
    return typeof block.uri === "string" && dataUrl.test(block.uri) ? { ...block, type: "image" } : item;
  });
};

const addMessage = (
  builder: ChatBuilder,
  message: JsonRecord,
  parts: readonly JsonRecord[],
  id: string
): void => {
  const kind = asText(message.role) ?? asText(message.type);
  const time = asRecord(message.time);
  builder.at(asTime(time.created));
  if (kind === "user") {
    const system = asText(message.system);
    if (system) builder.holdBack(system);
    // The newest version keeps what was typed on the message itself.
    builder.text("user", message.text, id);
    for (const file of Array.isArray(message.files) ? message.files : []) {
      builder.leaveOut("user", String(asRecord(file).mime ?? "").startsWith("image/") ? "picture" : "file", id);
    }
    for (const part of parts) addPart(builder, "user", part, id);
    return;
  }
  if (kind !== "assistant") return;
  builder.at(asTime(time.completed));
  const model = asRecord(message.model);
  builder.model(
    message.modelID ?? model.modelID ?? model.id ?? message.model,
    message.providerID ?? model.providerID
  );
  const own = Array.isArray(message.content) ? message.content.map(asRecord) : [];
  for (const part of own.length > 0 ? own : parts) addPart(builder, "assistant", part, id);
  const tokens = asRecord(message.tokens);
  const cache = asRecord(tokens.cache);
  builder.usage(
    asCount(tokens.input) + asCount(cache.read) + asCount(cache.write),
    asCount(tokens.output) + asCount(tokens.reasoning)
  );
};

export const createOpenCodeReader = (place: HistoryPlace): HistoryReader => {
  const folders = openCodeFolders(place);

  const chat = (session: SessionRow, location: string, sizeBytes: number): ScanEvent => ({
    chat: {
      chatKey: chatKeyFor("opencode", session.id),
      endedAt: session.updated,
      fileModifiedAt: session.updated,
      location,
      ...(session.directory ? { project: projectFolder(session.directory) } : {}),
      sizeBytes,
      source: "opencode",
      startedAt: session.started,
    },
    kind: "chat",
  });

  async function* findInDatabase(path: string, known: KnownChats, inDatabase: Set<string>): AsyncGenerator<ScanEvent> {
    const details = await lstat(path).catch(() => undefined);
    if (!details?.isFile()) return;
    let database: Database | undefined;
    try {
      database = openDatabase(path);
      const pause = createPause();
      for (const layout of layoutsIn(database)) {
        const size = database.query<{ readonly count: number; readonly size: number | null }, [string]>(
          `select count(*) as count, sum(length(data)) as size from ${layout.messages} where session_id = ?`
        );
        const partSize = hasTable(database, layout.parts)
          ? database.query<{ readonly size: number | null }, [string]>(
              `select sum(length(data)) as size from ${layout.parts} where session_id = ?`
            )
          : undefined;
        const sessions = database
          .query<SessionRow, []>(
            `select id, directory, parent_id as parent, time_created as started, time_updated as updated from ${layout.session}`
          )
          .all();
        for (const session of sessions) {
          await pause();
          if (!SESSION_ID.test(session.id) || inDatabase.has(session.id)) continue;
          inDatabase.add(session.id);
          if (session.parent) {
            yield { kind: "ignored", reason: "helper" };
            continue;
          }
          const location = `${path}#${session.id}`;
          if (known.get(location)?.modifiedAt === session.updated) {
            yield { kind: "same", location };
            continue;
          }
          const messages = size.get(session.id);
          if (!messages || messages.count < 2) {
            yield { kind: "ignored", reason: "empty" };
            continue;
          }
          yield chat(session, location, (messages.size ?? 0) + (partSize?.get(session.id)?.size ?? 0));
        }
      }
    } catch {
      yield { kind: "ignored", reason: "unreadable" };
    } finally {
      database?.close();
    }
  }

  async function* findInFiles(folder: string, known: KnownChats, inDatabase: ReadonlySet<string>): AsyncGenerator<ScanEvent> {
    const storage = join(folder, "storage");
    for (const project of await listFolder(join(storage, "session"))) {
      if (!project.isDirectory()) continue;
      for (const file of await listFolder(join(storage, "session", project.name))) {
        const id = basename(file.name, ".json");
        if (!file.isFile() || !SESSION_ID.test(id) || inDatabase.has(id)) continue;
        const location = join(storage, "session", project.name, file.name);
        try {
          const info = await readJson(storage, location, MAX_JSON_BYTES);
          const time = asRecord(info.time);
          const updated = asTime(time.updated) ?? Math.trunc((await stat(location)).mtimeMs);
          if (asText(info.parentID)) {
            yield { kind: "ignored", reason: "helper" };
            continue;
          }
          if (known.get(location)?.modifiedAt === updated) {
            yield { kind: "same", location };
            continue;
          }
          const messages = (await listFolder(join(storage, "message", id))).filter((entry) => entry.isFile());
          let sizeBytes = 0;
          let written = 0;
          for (const message of messages) {
            const parts = join(storage, "part", basename(message.name, ".json"));
            const sizes = await Promise.all(
              (await listFolder(parts)).map(async (part) => (await stat(join(parts, part.name))).size)
            );
            sizeBytes += sizes.reduce((sum, size) => sum + size, 0);
            if (sizes.length > 0) written += 1;
          }
          // A question that never got an answer leaves a message with nothing in it.
          if (written < 2) {
            yield { kind: "ignored", reason: "empty" };
            continue;
          }
          yield chat(
            {
              directory: asText(info.directory) ?? null,
              id,
              parent: null,
              started: asTime(time.created) ?? updated,
              updated,
            },
            location,
            sizeBytes
          );
        } catch (error) {
          if (!(error instanceof ChatProblem)) throw error;
          yield { kind: "ignored", reason: "unreadable" };
        }
      }
    }
  }

  async function* find(known: KnownChats): AsyncGenerator<ScanEvent> {
    for (const folder of folders) {
      if (!await realFolder(folder)) continue;
      const inDatabase = new Set<string>();
      yield* findInDatabase(join(folder, DATABASE), known, inDatabase);
      // Older versions kept every message in its own file, and some are never moved over.
      yield* findInFiles(folder, known, inDatabase);
    }
  }

  const folderOf = (location: string): string => {
    const folder = folders.find((candidate) => location.startsWith(candidate));
    if (!folder) throw new ChatProblem("unsafe_file");
    return folder;
  };

  /** Goes through a chat's messages in order, with the parts of each. */
  async function* messagesOf(location: string): AsyncGenerator<{
    readonly id: string;
    readonly message: JsonRecord;
    readonly parts: readonly JsonRecord[];
  }> {
    const folder = folderOf(location);
    const pause = createPause();
    const hash = location.lastIndexOf("#");
    if (hash > 0) {
      const id = location.slice(hash + 1);
      if (location.slice(0, hash) !== join(folder, DATABASE) || !SESSION_ID.test(id)) throw new ChatProblem("unsafe_file");
      let database: Database | undefined;
      try {
        database = openDatabase(join(folder, DATABASE));
        const layout = layoutsIn(database).find(({ session }) =>
          database!.query(`select 1 from ${session} where id = ?`).get(id) !== null
        );
        if (!layout) throw new ChatProblem("gone");
        const isNewest = layout.session === "session_v2";
        const parts = hasTable(database, layout.parts)
          ? database.query<{ readonly data: string; readonly type?: string }, [string]>(
              isNewest
                ? `select type, data from ${layout.parts} where message_id = ? order by ordinal`
                : `select data from ${layout.parts} where message_id = ? order by id`
            )
          : undefined;
        const messages = database.query<{ readonly data: string; readonly id: string; readonly type?: string }, [string]>(
          isNewest
            ? `select id, type, data from ${layout.messages} where session_id = ? order by seq`
            : `select id, data from ${layout.messages} where session_id = ? order by time_created, id`
        );
        for (const row of messages.iterate(id)) {
          yield {
            id: row.id,
            message: { ...(row.type ? { type: row.type } : {}), ...parse(row.data) },
            parts: (parts?.all(row.id) ?? []).map((part) => ({ ...(part.type ? { type: part.type } : {}), ...parse(part.data) })),
          };
          await pause();
        }
      } catch (error) {
        throw error instanceof ChatProblem ? error : new ChatProblem("unreadable");
      } finally {
        database?.close();
      }
      return;
    }
    const storage = join(folder, "storage");
    const id = basename(location, ".json");
    if (!SESSION_ID.test(id)) throw new ChatProblem("unsafe_file");
    // IDs start with the time they were made, so their order is the chat's order.
    const messages = (await listFolder(join(storage, "message", id)))
      .map((entry) => basename(entry.name, ".json"))
      .filter((name) => MESSAGE_ID.test(name))
      .sort();
    if (messages.length === 0) throw new ChatProblem("gone");
    for (const name of messages) {
      const parts = join(storage, "part", name);
      const files = (await listFolder(parts)).filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
      yield {
        id: name,
        message: await readJson(storage, join(storage, "message", id, `${name}.json`), MAX_JSON_BYTES),
        parts: await Promise.all(
          files.map((entry) => entry.name).sort().map((part) => readJson(storage, join(parts, part), MAX_JSON_BYTES))
        ),
      };
      await pause();
    }
  }

  return {
    find,
    read: async (location) => {
      const builder = createChatBuilder("opencode");
      for await (const { id, message, parts } of messagesOf(location)) addMessage(builder, message, parts, id);
      const now = Date.now();
      return builder.finish({ endedAt: now, model: "unknown", startedAt: now });
    },
    title: async (location) => {
      for await (const { message, parts } of messagesOf(location)) {
        if ((message.role ?? message.type) !== "user") continue;
        const typed = asText(message.text)
          ?? asText(parts.find((part) => part.type === "text" && part.synthetic !== true)?.text);
        if (typed) return typed;
      }
      return undefined;
    },
  };
};
