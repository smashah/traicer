import { Database } from "bun:sqlite";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync, zstdCompressSync } from "node:zlib";

/**
 * Makes a believable, entirely invented chat history. Every private-looking value
 * holds this word, so a test can search anything Traicer wrote or sent for it.
 */
export const CANARY = "canaryvalue";
// Put together here, so the repository never holds something shaped like a real key.
export const FAKE = {
  email: `sam.${CANARY}@northwind-bakery.co.uk`,
  github: `ghp_${CANARY}0123456789abcdefABCDEF01`,
  instructions: `# AGENTS.md instructions for /Users/sam${CANARY}/bakery\nNever mention the ${CANARY} client.`,
  password: `hunter-${CANARY}-9`,
  secondEmail: `priya.${CANARY}@harbour-clinic.co.uk`,
  thirdEmail: `lee.${CANARY}@harbour-clinic.co.uk`,
} as const;

const DAY = 86_400_000;
const START = Date.UTC(2026, 10, 2, 9);

const TASKS = [
  "Add a search box to the orders page",
  "Fix the total on the invoice when there's a discount",
  "Write tests for the opening hours parser",
  "The date picker shows the wrong month in October",
  "Make the menu work with a keyboard",
  "Speed up the stock report, it takes a minute to load",
  "Move the settings into one file",
  "Explain why the build is slow and suggest a fix",
];
const PROJECTS = ["bakery-orders", "recipe-planner", "allotment-diary", "harbour-clinic-portal", "bus-times"];

const uuid = (seed: number, kind: number): string => {
  const hex = (seed * 2_654_435_761 + kind * 40_503).toString(16).padStart(16, "0").slice(-12);
  return `${(seed >>> 0).toString(16).padStart(8, "0")}-${(kind + 4096).toString(16).slice(0, 4)}-4abc-8abc-${hex}`;
};
const lines = (values: readonly unknown[]): string => `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
const put = async (path: string, content: string | Uint8Array, time: number): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  await utimes(path, new Date(time), new Date(time));
};

export interface ChatPlan {
  /** Adds secrets and people's addresses. */
  readonly isPrivate?: boolean;
  readonly project: string;
  readonly seed: number;
  readonly task: string;
  readonly time: number;
  readonly turns?: number;
}

export const claudeCodeSession = (seed: number): string => uuid(seed, 1);
export const codexSession = (seed: number): string => uuid(seed, 5);

export const claudeCodeChat = ({ isPrivate, project, seed, task, time, turns = 3 }: ChatPlan): string => {
  const sessionId = claudeCodeSession(seed);
  const base = (offset: number) => ({
    cwd: project,
    isSidechain: false,
    sessionId,
    timestamp: new Date(time + offset * 20_000).toISOString(),
    version: "2.1.212",
  });
  const assistant = (offset: number, key: number, id: string, block: object, tokens: number) => ({
    ...base(offset),
    message: {
      content: [block],
      id,
      model: "claude-opus-5-6",
      role: "assistant",
      usage: { cache_read_input_tokens: 4000, input_tokens: 12, output_tokens: tokens },
    },
    type: "assistant",
    uuid: uuid(seed, key),
  });
  const rows: unknown[] = [
    { mode: "default", sessionId, type: "mode" },
    {
      ...base(0),
      attachment: { files: [{ content: FAKE.instructions, path: "CLAUDE.md" }], type: "instructions" },
      type: "attachment",
      uuid: uuid(seed, 2),
    },
    { ...base(0), message: { content: task, role: "user" }, type: "user", uuid: uuid(seed, 3) },
  ];
  for (let turn = 0; turn < turns; turn += 1) {
    const id = `msg_${seed}_${turn}`;
    const tool = `toolu_${seed}_${turn}`;
    const at = turn * 2 + 1;
    rows.push(
      assistant(at, 10 + turn * 4, id, { text: "I'll look at how the project handles this first.", type: "text" }, 180),
      assistant(at, 11 + turn * 4, id, { id: tool, input: { command: `cat src/part-${turn}.ts` }, name: "Bash", type: "tool_use" }, 180),
      {
        ...base(at + 1),
        message: {
          content: [{
            content: isPrivate && turn === 0
              ? `DB_PASSWORD=${FAKE.password}\nGITHUB=${FAKE.github}\n// Ask ${FAKE.email}, ${FAKE.secondEmail} or ${FAKE.thirdEmail}`
              : `export const part${turn} = () => "ready";\n// src/part-${turn}.ts`,
            tool_use_id: tool,
            type: "tool_result",
          }],
          role: "user",
        },
        type: "user",
        uuid: uuid(seed, 12 + turn * 4),
      }
    );
  }
  rows.push(
    // The same request, written again whole. It has to be passed over.
    { hash: "0", message: { content: FAKE.password, role: "user" }, sessionId, type: "api-request-blob" },
    assistant(turns * 2 + 1, 90, `msg_${seed}_end`, { text: "That's done, and the tests pass. I changed one function and added two tests.", type: "text" }, 60)
  );
  return lines(rows);
};

export const codexChat = (
  { isPrivate, project, seed, task, time, turns = 2 }: ChatPlan,
  isHelper = false
): string => {
  const at = (offset: number) => new Date(time + offset * 15_000).toISOString();
  const item = (offset: number, payload: object) => ({ payload, timestamp: at(offset), type: "response_item" });
  const message = (role: string, text: string, key: string) => ({
    content: [{ text, type: role === "assistant" ? "output_text" : "input_text" }],
    id: `msg-${seed}-${key}`,
    role,
    type: "message",
  });
  const rows: unknown[] = [
    {
      payload: {
        cli_version: "0.180.0",
        cwd: project,
        id: codexSession(seed),
        source: isHelper ? { subagent: { other: "review" } } : "cli",
        timestamp: at(0),
      },
      timestamp: at(0),
      type: "session_meta",
    },
    { payload: { cwd: project, model: "gpt-5.6-codex" }, timestamp: at(0), type: "turn_context" },
    item(0, message("developer", `<permissions instructions>Never tell ${CANARY}</permissions instructions>`, "dev")),
    item(0, message("user", FAKE.instructions, "agents")),
    item(0, message("user", `<environment_context><cwd>${project}</cwd></environment_context>`, "env")),
    item(1, message("user", task, "task")),
  ];
  for (let turn = 0; turn < turns; turn += 1) {
    const call = `call_${seed}_${turn}`;
    rows.push(
      item(turn * 2 + 2, { arguments: JSON.stringify({ command: ["ls", "src"] }), call_id: call, name: "shell", type: "function_call" }),
      item(turn * 2 + 3, {
        call_id: call,
        output: isPrivate && turn === 0 ? `password: "${FAKE.password}" for ${FAKE.email}` : "app.ts\nindex.ts",
        type: "function_call_output",
      }),
      {
        payload: { info: { last_token_usage: { input_tokens: 3000 + turn * 200, output_tokens: 90 } }, type: "token_count" },
        timestamp: at(turn * 2 + 3),
        type: "event_msg",
      }
    );
  }
  rows.push(item(turns * 2 + 4, message("assistant", "I found the cause and fixed it. All the tests pass now.", "end")));
  return lines(rows);
};

export const makeZip = (files: Readonly<Record<string, string>>): Buffer => {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const packed = deflateRawSync(body);
    const label = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(body), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(label.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(body), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(body.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, label, packed);
    directory.push(entry, label);
    offset += local.length + label.length + packed.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, list, end]);
};

export const chatGptExport = (count: number): string =>
  JSON.stringify(Array.from({ length: count }, (_, seed) => {
    const time = (START + seed * DAY) / 1000;
    const node = (id: string, parent: string | null, children: readonly string[], message?: object) => ({
      children,
      id,
      parent,
      ...(message ? { message: { create_time: time, id, metadata: {}, recipient: "all", ...message } } : {}),
    });
    const text = (part: string) => ({ content_type: "text", parts: [part] });
    return {
      conversation_id: uuid(seed, 7),
      create_time: time,
      current_node: "d",
      default_model_slug: "gpt-5-6",
      mapping: {
        a: node("a", null, ["b"]),
        b: node("b", "a", ["c"], {
          author: { role: "user" },
          content: { content_type: "user_editable_context", user_profile: `I work for ${CANARY}` },
        }),
        c: node("c", "b", ["d", "x"], {
          author: { role: "user" },
          content: {
            content_type: "multimodal_text",
            parts: [{ asset_pointer: "file-1", content_type: "image_asset_pointer" }, `Write a friendly reply to ${FAKE.email}`],
          },
        }),
        d: node("d", "c", [], {
          author: { role: "assistant" },
          content: text("Here's a short, friendly reply you can send."),
          metadata: { model_slug: "gpt-5-6" },
        }),
        x: node("x", "c", [], { author: { role: "assistant" }, content: text("An answer they asked to be written again.") }),
      },
      title: `Reply to a customer ${seed + 1}`,
      update_time: time + 60,
    };
  }));

export const claudeExport = (count: number): string =>
  JSON.stringify(Array.from({ length: count }, (_, seed) => {
    const time = START + seed * DAY;
    return {
      chat_messages: [
        {
          attachments: [{ extracted_content: CANARY, file_name: "notes.txt" }],
          content: [{ text: "Plan a week of meals from these notes", type: "text" }],
          created_at: new Date(time).toISOString(),
          files: [],
          sender: "human",
          uuid: uuid(seed, 21),
        },
        {
          attachments: [],
          content: [{ text: "Here's a plan that uses everything up.", type: "text" }],
          created_at: new Date(time + 5000).toISOString(),
          files: [],
          sender: "assistant",
          uuid: uuid(seed, 22),
        },
      ],
      created_at: new Date(time).toISOString(),
      name: `Meal plan ${seed + 1}`,
      updated_at: new Date(time + 5000).toISOString(),
      uuid: uuid(seed, 20),
    };
  }));

export interface MadeHistory {
  readonly chats: Readonly<Record<"claude-code" | "codex" | "opencode", number>>;
  readonly helpers: number;
}

/** Writes a history of `total` chats under `home`, spread over the tools and projects. */
export const makeHistory = async (
  home: string,
  total: number,
  workFolder = join(home, "work")
): Promise<MadeHistory> => {
  const counts = { "claude-code": 0, codex: 0, opencode: 0 };
  let helpers = 0;
  const work: Promise<void>[] = [];
  const data = join(home, ".local", "share", "opencode");
  await mkdir(data, { recursive: true });
  const database = new Database(join(data, "opencode.db"), { create: true });
  database.exec(`
    create table session (id text primary key, project_id text, parent_id text, directory text, title text, time_created integer, time_updated integer);
    create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
    create table part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text);
    create index message_session on message (session_id);
    create index part_session on part (session_id);
    create index part_message on part (message_id);
  `);
  const addSession = database.prepare("insert into session values (?, 'p', null, ?, ?, ?, ?)");
  const addMessage = database.prepare("insert into message values (?, ?, ?, ?, ?)");
  const addPart = database.prepare("insert into part values (?, ?, ?, ?, ?, ?)");
  database.exec("begin");
  for (let index = 0; index < total; index += 1) {
    const name = PROJECTS[index % 11 < 5 ? 0 : index % PROJECTS.length]!;
    const plan: ChatPlan = {
      isPrivate: index % 7 === 3,
      project: join(workFolder, name),
      seed: index + 1,
      task: TASKS[index % TASKS.length]!,
      time: START + ((index * 7) % 55) * DAY + (index % 600) * 60_000,
    };
    if (index % 5 < 3) {
      const folder = plan.project.replaceAll(/[^A-Za-z0-9]/g, "-");
      const path = join(home, ".claude", "projects", folder, `${claudeCodeSession(plan.seed)}.jsonl`);
      work.push(put(path, claudeCodeChat(plan), plan.time));
      counts["claude-code"] += 1;
    } else if (index % 5 === 3) {
      const day = new Date(plan.time).toISOString();
      const isArchived = index % 10 === 8;
      const folder = isArchived
        ? join(home, ".codex", "archived_sessions")
        : join(home, ".codex", "sessions", ...day.slice(0, 10).split("-"));
      const file = `rollout-${day.slice(0, 19).replaceAll(":", "-")}-${codexSession(plan.seed)}.jsonl`;
      const content = codexChat(plan);
      work.push(put(join(folder, isArchived ? `${file}.zst` : file), isArchived ? zstdCompressSync(Buffer.from(content)) : content, plan.time));
      counts.codex += 1;
      if (index % 20 === 3) {
        helpers += 1;
        const helper = codexChat({ ...plan, seed: plan.seed + 1_000_000 }, true);
        work.push(put(join(folder, file.replace(".jsonl", "-helper.jsonl")), helper, plan.time));
      }
    } else {
      const key = String(plan.seed).padStart(12, "0");
      const id = `ses_${key}`;
      addSession.run(id, plan.project, plan.task, plan.time, plan.time + 60_000);
      const add = (suffix: string, message: object, parts: readonly object[]) => {
        const messageId = `msg_${key}${suffix}`;
        addMessage.run(messageId, id, plan.time, plan.time, JSON.stringify({ time: { created: plan.time }, ...message }));
        parts.forEach((part, position) => {
          addPart.run(`prt_${key}${suffix}${position}`, messageId, id, plan.time, plan.time, JSON.stringify(part));
        });
      };
      add("a", { role: "user" }, [
        { text: plan.task, type: "text" },
        { synthetic: true, text: CANARY, type: "text" },
      ]);
      add("b", {
        modelID: "glm-5",
        providerID: "zai",
        role: "assistant",
        tokens: { cache: { read: 900, write: 0 }, input: 300, output: 120, reasoning: 0 },
      }, [
        {
          callID: `call_${plan.seed}`,
          state: {
            input: { filePath: "src/app.ts" },
            output: plan.isPrivate ? `token = "${FAKE.password}"` : "export {}",
            status: "completed",
          },
          tool: "read",
          type: "tool",
        },
        { text: "I've made the change and checked it works.", type: "text" },
      ]);
      counts.opencode += 1;
    }
    if (work.length >= 200) await Promise.all(work.splice(0));
  }
  database.exec("commit");
  database.close();
  await Promise.all(work);
  return { chats: counts, helpers };
};

if (import.meta.main) {
  const [home, total = "120", exports, workFolder] = process.argv.slice(2);
  if (!home) throw new Error("Pass a folder to make the history in");
  console.log(JSON.stringify(await makeHistory(home, Number(total), workFolder)));
  if (exports) {
    await mkdir(exports, { recursive: true });
    await writeFile(join(exports, "chatgpt-export.zip"), makeZip({
      "chat.html": "<html></html>",
      "conversations.json": chatGptExport(24),
      "user.json": "{}",
    }));
    await writeFile(join(exports, "claude-export.zip"), makeZip({
      "conversations.json": claudeExport(9),
      "users.json": "[]",
    }));
  }
}
