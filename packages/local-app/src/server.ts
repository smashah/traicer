import { hostname } from "node:os";
import { join } from "node:path";

import { type HistoryPlace, ChatProblem } from "@traice/chat-history";
import { AGENT_INSTRUCTIONS_SETTINGS, HISTORY_SOURCES, TRACE_PROVENANCES } from "@traice/domain";
import type { MarketplaceFetch } from "@traice/marketplace-client";
import { openOperationalState } from "@traice/state-sqlite";
import { type Context, Hono } from "hono";

import { addressProblem, createAccess, SECURITY_HEADERS } from "./access";
import { createChatLibrary } from "./chats";
import {
  type AppOverview,
  type AppSettings,
  type ChatFilter,
  type ChatPreview,
  type CloudflareStatus,
  type LinkName,
  LINKS,
  type ProjectList,
  type StorageForm,
} from "./contract";
import { agreeRecordingRules, randomToken, readSetupProgress } from "./device-connection";
import { type AppHost, type Computer, hasStorage, type Identity, SettingsProblem } from "./host";
import { NOT_CONFIGURED, readMarketStorage } from "./market-storage";
import { createRecorder } from "./recorder";
import { RECORDED_TOOLS, scopeFrom } from "./recording-command";
import { createSaver, sendSummaries } from "./saver";
import { createSignIn, RETURN_PATH, type SignInPage, SignInProblem } from "./sign-in";
import { checkStorage, parseStorageDetails, StorageProblem } from "./storage-details";
import { createSavedTraces } from "./traces";

export interface AppAsset {
  readonly body: string;
  readonly type: string;
}

export interface LocalAppOptions {
  readonly assets: Readonly<Record<string, AppAsset>>;
  /** Where Traicer keeps its settings and database. */
  readonly directory: string;
  readonly host: AppHost;
  readonly marketplaceFetch?: MarketplaceFetch;
  readonly onQuit?: () => void;
  readonly onStorageReturn?: () => void;
  readonly place?: HistoryPlace;
  readonly version: string;
}

const MAX_JSON_BYTES = 256 * 1024;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_WORD = 200;
const MAX_WORDS = 500;
const PAGE_LIMIT = 200;
const PREVIEW_LIMIT = 60;
const TIDY_MS = 60_000;
const ACCOUNT_REFRESH_MS = 60_000;
const STORAGE_RETURN_PATH = "/storage-return";
const STORAGE_RETURN_MS = 15 * 60_000;
const SYSTEM_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };
const CHAT_STATUSES = ["checked", "failed", "found", "queued", "recorded", "saved", "saving"] as const;
const TRACE_ID = /^[A-Za-z0-9_-]{8,128}$/;
const CHAT_KEY = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[0-9a-f-]{36}$/i;

/** Something the person can act on. Only these messages are ever shown; any other error is hidden. */
class AppProblem extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 404 | 409 | 422 = 400) {
    super(message);
  }
}

const CHAT_PROBLEMS: Readonly<Record<ChatProblem["code"], string>> = {
  empty: "There's nothing to save in this chat.",
  gone: "This chat isn't on this computer any more. If it came from a file you added, add the file again.",
  not_an_export: "Traicer can't find any chats in that file. Choose the ZIP that ChatGPT or Claude sent you, or the conversations.json inside it.",
  too_big: "This is too big for Traicer to read.",
  unreadable: "Traicer couldn't read this chat.",
  unsafe_file: "Traicer won't open this, because it points to a place outside the tool's own folder.",
};

type Fields = Readonly<Record<string, unknown>>;

const readBody = async (request: Request): Promise<Fields> => {
  const body = await request.text();
  if (body.length > MAX_JSON_BYTES) throw new AppProblem("too_big", "That's too much at once.");
  try {
    const value: unknown = JSON.parse(body || "{}");
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Fields;
  } catch {
    // Falls through to the same answer as any other body that isn't right.
  }
  throw new AppProblem("invalid", "Traicer didn't understand that.");
};

const oneOf = <T extends string>(value: unknown, values: readonly T[]): T | undefined =>
  values.find((candidate) => candidate === value);

const wholeNumber = (value: string | undefined, fallback: number, maximum: number): number => {
  const number = Number(value ?? fallback);
  return Number.isSafeInteger(number) && number >= 0 ? Math.min(number, maximum) : fallback;
};

const parseFilter = (value: Fields): ChatFilter => {
  const source = oneOf(value.source, HISTORY_SOURCES);
  const status = oneOf(value.status, CHAT_STATUSES);
  const choice = oneOf(value.choice, ["selected", "skipped"] as const);
  const time = (given: unknown) => typeof given === "number" && Number.isFinite(given) ? given : undefined;
  const since = time(value.since);
  const until = time(value.until);
  const chatKeys = Array.isArray(value.chatKeys)
    ? value.chatKeys.filter((key): key is string => typeof key === "string" && CHAT_KEY.test(key)).slice(0, PAGE_LIMIT)
    : undefined;
  return {
    ...(chatKeys ? { chatKeys } : {}),
    ...(choice ? { choice } : {}),
    ...(value.flagged === true ? { flagged: true } : {}),
    ...(value.project === null || typeof value.project === "string" ? { project: value.project } : {}),
    ...(since === undefined ? {} : { since }),
    ...(source ? { source } : {}),
    ...(status ? { status } : {}),
    ...(until === undefined ? {} : { until }),
  };
};

const escapeHtml = (value: string): string =>
  value.replaceAll(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);

// A cross-site HTTP redirect would be refused at /. Start a new navigation from
// this local document instead. Only the original tab has the session to resume.
const returnPage = (connected: boolean, message: string, page?: SignInPage | "confirm-storage"): string => {
  const title = connected ? "You’re connected to Traice Market!" : "This computer isn't connected";
  const destination = page === "earnings" ? "/#/earnings" : page === "confirm-storage" ? "/#/storage?from=earnings" : "/#/storage";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${page ? `<meta http-equiv="refresh" content="0;url=${destination}">` : ""}
<title>${escapeHtml(title)}</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/app.css"></head>
<body><main class="lonely">
${connected ? '<span class="linked-mark" aria-hidden="true">✓</span>' : ""}
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
${page ? `<a class="button primary" href="${destination}">${page === "earnings" ? "Back to potential earnings" : "Back to storage and account"}</a>` : ""}
</main></body></html>`;
};

export const startLocalApp = (options: LocalAppOptions) => {
  const { host } = options;
  const state = openOperationalState(join(options.directory, "traicer-state.db"));
  const access = createAccess();
  let storageReturn: { state: string; expiresAt: number; managing: boolean } | undefined;
  const library = createChatLibrary({
    ...(options.place ? { place: options.place } : {}),
    shelfDirectory: join(options.directory, "cache", "added-files"),
    state,
  });
  const recorder = createRecorder(host);
  const traces = createSavedTraces({
    cacheDirectory: join(options.directory, "cache", "decrypted"),
    library,
    ...(options.marketplaceFetch ? { marketplaceFetch: options.marketplaceFetch } : {}),
    state,
  });
  const agentInstructions = (computer: Identity | undefined) =>
    computer?.settings.privacy?.agentInstructions ?? "on-request";

  // Secrets stay in this process's memory. They're read again only after something changes them.
  let computer: Promise<Identity | undefined> | undefined;
  let stamp: string | undefined;
  const loadComputer = async (): Promise<Identity | undefined> => {
    const now = await host.stamp();
    if (!computer || now !== stamp) {
      stamp = now;
      computer = host.load().catch((error: unknown) => {
        computer = undefined;
        throw error;
      });
    }
    return computer;
  };
  const reload = (): Promise<Identity | undefined> => {
    computer = undefined;
    return loadComputer();
  };
  const connectedComputer = async (): Promise<Computer> => {
    const current = await loadComputer();
    if (!hasStorage(current)) throw new AppProblem("no_storage", "Connect your storage first.", 409);
    return current;
  };

  let pendingRestart = Promise.resolve();
  const restartRecorder = (): Promise<void> => {
    const next = pendingRestart.then(host.recorder.stop).then(host.recorder.start);
    pendingRestart = next.catch(() => undefined);
    return next;
  };

  let account: { readonly at: number; readonly nextUrl?: string; readonly organisation?: string } | undefined;
  let askingAccount: Promise<void> | undefined;
  /** Who this computer belongs to, as Traice tells it. Asked now and then, and never waited for. */
  const refreshAccount = (current: Identity): void => {
    const credential = current.secrets.marketplaceCredential;
    if (!credential || askingAccount || (account && Date.now() - account.at < ACCOUNT_REFRESH_MS)) return;
    askingAccount = readSetupProgress(
      current.settings.marketplace.apiBaseUrl,
      credential,
      options.marketplaceFetch ? { fetch: options.marketplaceFetch } : {}
    ).then(async (progress) => {
      if ((await loadComputer())?.secrets.marketplaceCredential !== credential) return;
      account = {
        at: Date.now(),
        ...(progress ? { organisation: progress.organisation } : {}),
        ...(progress?.nextUrl ? { nextUrl: progress.nextUrl } : {}),
      };
    }).catch(() => undefined).finally(() => {
      askingAccount = undefined;
    });
  };

  const saver = createSaver({
    agentInstructions,
    computer: connectedComputer,
    library,
    ...(options.marketplaceFetch ? { marketplaceFetch: options.marketplaceFetch } : {}),
    onFinished: async () => {
      await recorder.refreshSummaries();
    },
    state,
  });

  // Multiple windows share one key store. Don't change the destination under an active save.
  let changingSetup = false;
  const changeSetup = async <T>(change: () => Promise<T>): Promise<T> => {
    if (changingSetup) throw new AppProblem("busy", "Another setup change is in progress. Try again in a moment.", 409);
    if (saver.status().state === "running") throw new AppProblem("busy", "Pause saving before changing your account or storage.", 409);
    changingSetup = true;
    try {
      await Promise.all([saver.close(), pendingRestart]);
      return await change();
    } finally {
      changingSetup = false;
    }
  };
  const signIn = createSignIn({
    computerName: hostname().replace(/\.local$/u, ""),
    ...(options.marketplaceFetch ? { dependencies: { fetch: options.marketplaceFetch } } : {}),
    isDesktop: host.desktop !== undefined,
    onConnected: (connected) => changeSetup(async () => {
      const current = await loadComputer();
      if (!current) throw new Error("The settings couldn't be read");
      const rules = await agreeRecordingRules({
        ...current.settings,
        device: { ...current.settings.device, id: connected.deviceId },
      }, {
        credential: connected.credential,
        signingPrivateKey: current.secrets.signingPrivateKey,
      }, options.marketplaceFetch ? { fetch: options.marketplaceFetch } : {});
      await host.saveAccount(connected);
      await host.saveRecordingRules(rules);
      account = undefined;
      const ready = await reload();
      if (ready) refreshAccount(ready);
      if (!hasStorage(ready)) return;
      // The recorder reports the storage check and the test run as it starts.
      void restartRecorder()
        .catch(() => undefined)
        .then(async () => {
          await sendSummaries(state, ready, options.marketplaceFetch);
          await recorder.refreshSummaries();
        })
        .catch(() => undefined);
    }),
    system: SYSTEM_NAMES[process.platform] ?? process.platform,
    version: options.version,
  });

  let lastUsedAt = Date.now();
  const app = new Hono();
  const origin = () => `http://127.0.0.1:${server.port}`;

  app.onError((error, context) => {
    if (error instanceof AppProblem) return context.json({ code: error.code, message: error.message }, error.status);
    if (error instanceof SettingsProblem) return context.json({ code: "settings", message: error.message }, 422);
    if (error instanceof StorageProblem) return context.json({ code: "storage", message: error.message }, 422);
    if (error instanceof SignInProblem) return context.json({ code: "sign_in", message: error.message }, 422);
    if (error instanceof ChatProblem) return context.json({ code: error.code, message: CHAT_PROBLEMS[error.code] }, 422);
    // The real error can hold a path or part of a chat, so it goes nowhere.
    return context.json({ code: "unexpected", message: "Something went wrong. Try again." }, 500);
  });

  // The `traicer` command asks for a window with the secret from its private file.
  app.post("/api/open", (context) => {
    if (!access.isOpener(context.req.raw)) return context.json({ code: "forbidden", message: "Not allowed" }, 403);
    return context.json({ url: `${origin()}/#ticket=${access.createTicket()}`, version: options.version });
  });
  app.post("/api/close", (context) => {
    if (!access.isOpener(context.req.raw)) return context.json({ code: "forbidden", message: "Not allowed" }, 403);
    setTimeout(() => options.onQuit?.(), 50);
    return context.json({ ok: true });
  });
  app.post("/api/session", async (context) => {
    const { ticket } = await readBody(context.req.raw);
    const session = typeof ticket === "string" ? access.redeem(ticket) : undefined;
    return session
      ? context.json({ session })
      : context.json({ code: "forbidden", message: "This window has expired." }, 403);
  });

  app.get(RETURN_PATH, async (context) => {
    try {
      const page = await signIn.finish(new URL(context.req.url).searchParams);
      if (host.desktop) return context.html(returnPage(true, "You can close this tab and carry on in the Traicer app."));
      return context.html(returnPage(true, page === "earnings" ? "Taking you back to your earnings estimate…" : "Taking you back to storage…", page));
    } catch (error) {
      const problem = error instanceof SignInProblem ? error : undefined;
      const message = problem?.message ?? "Something went wrong. Go back to Traicer and try again.";
      return context.html(returnPage(false, message, host.desktop ? undefined : problem?.returnTo));
    }
  });

  // A return can only bring the app forward. The signed-in window independently
  // reads the chosen bucket from Market and still asks before using it.
  app.get(STORAGE_RETURN_PATH, (context) => {
    if (!storageReturn || storageReturn.expiresAt <= Date.now() || context.req.query("state") !== storageReturn.state) {
      return context.text("This return link has expired. Open Storage in Traicer to confirm your bucket.", 400);
    }
    const { managing } = storageReturn;
    storageReturn = undefined;
    if (host.desktop) {
      options.onStorageReturn?.();
      return context.html(returnPage(true, "Confirm the bucket in Traicer. You can close this tab."));
    }
    return context.html(managing
      ? returnPage(true, "Taking you back to storage…", "storage")
      : returnPage(true, "Taking you back to confirm your bucket…", "confirm-storage"));
  });

  for (const [path, asset] of Object.entries(options.assets)) {
    app.get(path, (context) => context.body(asset.body, 200, { "content-type": asset.type }));
  }

  app.use("/api/*", async (context, next) => {
    if (!access.hasSession(context.req.raw)) {
      return context.json({ code: "no_session", message: "Open Traicer again from its icon, or by running traicer." }, 401);
    }
    return next();
  });

  app.get("/api/overview", async (context) => {
    const current = await loadComputer();
    if (current) refreshAccount(current);
    const { total: _total, ...totals } = { ...state.chats.totals(), total: 0 };
    const counts = state.counts();
    const storage = hasStorage(current) ? current.settings.storage : undefined;
    const endpoint = storage ? new URL(storage.endpoint).hostname : undefined;
    const step = state.readSetting("app.step");
    const overview: AppOverview = {
      account: {
        apiBaseUrl: current?.settings.marketplace.apiBaseUrl ?? "https://api.traice.market",
        isConnected: Boolean(current?.secrets.marketplaceCredential),
        ...(account?.nextUrl ? { nextUrl: account.nextUrl } : {}),
        ...(account?.organisation ? { organisation: account.organisation } : {}),
        signIn: signIn.status(),
      },
      chats: { ...totals, sources: state.chats.sourceCounts(), total: totals.chats },
      check: library.checkStatus(),
      isDesktop: host.desktop !== undefined,
      isWelcomed: state.readSetting("app.welcomed") === "yes",
      recorder: await recorder.status(),
      removedFromSelected: state.chats.removedFromSelected(),
      save: saver.status(),
      scan: library.scanStatus(),
      ...(step ? { step } : {}),
      storage: {
        ...(storage ? { bucket: storage.bucket } : {}),
        ...(storage?.connectionId ? { connectionId: storage.connectionId, managed: true } : {}),
        isConnected: Boolean(storage),
        ...(endpoint
          ? {
              place: endpoint.endsWith(".r2.cloudflarestorage.com")
                ? "Cloudflare R2"
                : endpoint.endsWith(".amazonaws.com") ? "Amazon S3" : endpoint,
            }
          : {}),
      },
      summaries: { sent: counts.committed, waiting: counts.pending },
      traces: state.savedCounts(),
      version: options.version,
    };
    return context.json(overview);
  });

  app.post("/api/step", async (context) => {
    const { step } = await readBody(context.req.raw);
    if (typeof step !== "string" || !/^[a-z]{2,20}$/.test(step)) throw new AppProblem("invalid", "That step doesn't exist.");
    state.saveSetting("app.step", step);
    if (step === "finished") state.saveSetting("app.welcomed", "yes");
    return context.json({ ok: true });
  });

  app.post("/api/scan", (context) => {
    void library.scan().catch(() => undefined);
    return context.json(library.scanStatus());
  });

  app.get("/api/projects", (context) => {
    const source = oneOf(context.req.query("source"), HISTORY_SOURCES);
    const list: ProjectList = {
      leftOut: state.chats.leftOutProjects(),
      projects: state.chats.projects(source),
    };
    return context.json(list);
  });
  app.post("/api/projects/leave-out", async (context) => {
    const { leftOut, project } = await readBody(context.req.raw);
    if (typeof project !== "string" || project.length > 4096) throw new AppProblem("invalid", "Choose a project.");
    state.chats.leaveOutProject(project, leftOut === true);
    return context.json({ ok: true });
  });

  app.post("/api/chats", async (context) => {
    const body = await readBody(context.req.raw);
    return context.json(await library.list(
      parseFilter(body),
      wholeNumber(String(body.limit ?? 50), 50, PAGE_LIMIT),
      wholeNumber(String(body.offset ?? 0), 0, Number.MAX_SAFE_INTEGER)
    ));
  });
  app.post("/api/chats/choose", async (context) => {
    const body = await readBody(context.req.raw);
    const { filter } = body;
    const isFilter = filter !== null && typeof filter === "object" && !Array.isArray(filter);
    const choice = body.choice === null ? null : oneOf(body.choice, ["selected", "skipped"] as const);
    if (!isFilter || choice === undefined) throw new AppProblem("invalid", "Choose some chats.");
    return context.json({ changed: state.chats.choose(parseFilter(filter as Fields), choice) });
  });

  const chat = (context: Context) => {
    const key = context.req.param("key") ?? "";
    const row = CHAT_KEY.test(key) ? state.chats.get(key) : undefined;
    if (!row) throw new AppProblem("gone", CHAT_PROBLEMS.gone, 404);
    return row;
  };
  app.get("/api/chats/:key/preview", async (context) => {
    const row = chat(context);
    const preview = await library.preview(row);
    const changedOnly = context.req.query("changed") === "yes";
    const page: ChatPreview = {
      changed: preview.changed,
      chat: await library.present(row),
      heldBack: preview.heldBack,
      messages: preview.page(
        wholeNumber(context.req.query("from"), 0, Number.MAX_SAFE_INTEGER),
        wholeNumber(context.req.query("count"), PREVIEW_LIMIT, PREVIEW_LIMIT),
        { changedOnly }
      ),
      model: preview.model,
      picturesLeftOut: preview.picturesLeftOut,
      removed: preview.removed,
      total: preview.total,
      words: { everywhere: state.chats.words(), here: state.chats.words(row.chatKey) },
    };
    return context.json(page);
  });
  app.get("/api/chats/:key/messages/:index", async (context) => {
    const preview = await library.preview(chat(context));
    const [message] = preview.page(wholeNumber(context.req.param("index"), 0, Number.MAX_SAFE_INTEGER), 1, { isWhole: true });
    if (!message) throw new AppProblem("gone", "That message isn't in this chat.", 404);
    return context.json(message);
  });

  app.post("/api/words", async (context) => {
    const { change, chatKey, word } = await readBody(context.req.raw);
    const cleaned = typeof word === "string" ? word.trim() : "";
    if (cleaned.length < 2 || cleaned.length > MAX_WORD) {
      throw new AppProblem("invalid", "Type between 2 and 200 letters.");
    }
    if (chatKey !== undefined && (typeof chatKey !== "string" || !CHAT_KEY.test(chatKey))) {
      throw new AppProblem("invalid", "Choose a chat.");
    }
    if (change === "add" && state.chats.words(chatKey ?? "").length >= MAX_WORDS) {
      throw new AppProblem("too_many", "That's as many words as Traicer can look for.", 409);
    }
    library.changeWords(change === "remove" ? "remove" : "add", cleaned, chatKey);
    return context.json({ ok: true });
  });

  app.post("/api/check", async (context) => {
    const { action } = await readBody(context.req.raw);
    if (action === "stop") library.stopCheck();
    else library.startCheck();
    return context.json(library.checkStatus());
  });

  app.post("/api/files", async (context) => {
    const { body } = context.req.raw;
    if (!body) throw new ChatProblem("not_an_export");
    // Start reading the request before opening the encrypted working files.
    const reader = body.getReader();
    try {
      const first = await reader.read();
      if (first.done) throw new ChatProblem("not_an_export");
      async function* chunks(initial: Uint8Array): AsyncGenerator<Uint8Array> {
        yield initial;
        for (;;) {
          const next = await reader.read();
          if (next.done) return;
          yield next.value;
        }
      }
      const added = await library.addFile(chunks(first.value));
      return context.json({ chats: added.chats.length, ignored: added.ignored, source: added.chats[0]?.source });
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  });

  const storageComputer = async () => {
    try {
      return await loadComputer();
    } catch (error) {
      if (error instanceof SettingsProblem) throw error;
      throw new SettingsProblem("Traicer couldn’t read the settings on this computer. Check that Traicer can open its settings folder.");
    }
  };

  app.get("/api/storage/cloudflare", async (context) => {
    const { configured, connection } = await readMarketStorage(await storageComputer(), options.marketplaceFetch);
    const status: CloudflareStatus = {
      configured,
      connection: connection ? { bucket: connection.bucket, id: connection.connectionId } : null,
    };
    return context.json(status);
  });

  app.post("/api/storage/cloudflare/open", async (context) => {
    const computer = await storageComputer();
    const { configured, connection, url } = await readMarketStorage(computer, options.marketplaceFetch);
    if (!configured && !connection) throw new StorageProblem(NOT_CONFIGURED);
    const picker = new URL(url);
    storageReturn = { state: randomToken(32), expiresAt: Date.now() + STORAGE_RETURN_MS, managing: hasStorage(computer) };
    picker.searchParams.set("traicerReturn", `${server.port}.${storageReturn.state}`);
    if (host.desktop) host.openInBrowser(picker.href);
    return context.json({ url: picker.href });
  });

  app.post("/api/storage/cloudflare/connect", (context) => changeSetup(async () => {
    const { id } = await readBody(context.req.raw);
    const current = await storageComputer();
    const { configured, connection, market } = await readMarketStorage(current, options.marketplaceFetch);
    if (!configured || !host.saveCloudflareStorage) throw new StorageProblem(NOT_CONFIGURED);
    if (!connection || id !== connection.connectionId) {
      throw new StorageProblem("The bucket choice changed. Refresh and confirm which bucket to use.");
    }
    if (current?.settings.storage?.connectionId && current.settings.storage.connectionId !== id) {
      throw new StorageProblem("Disconnect the previous bucket on this computer first.");
    }
    await checkStorage(connection, market);
    try {
      await host.saveCloudflareStorage(connection);
    } catch {
      throw new StorageProblem("The R2 file check passed, but Traicer couldn’t finish saving your settings. Check that this computer has space and that Traicer can write to its settings folder.");
    }
    try {
      const ready = await reload();
      if (!hasStorage(ready) || ready.settings.storage.connectionId !== id) {
        throw new SettingsProblem("Check which bucket is connected to this computer before you continue.");
      }
    } catch (error) {
      const message = error instanceof SettingsProblem ? error.message : "Traicer couldn’t reopen its settings on this computer. Check the connection again to continue.";
      throw new AppProblem("bucket_saved", message, 422);
    }
    void restartRecorder().catch(() => undefined);
    return context.json({ ok: true });
  }));

  app.post("/api/storage/cloudflare/disconnect", (context) => changeSetup(async () => {
    const { id } = await readBody(context.req.raw);
    const current = await storageComputer();
    if (!host.forgetCloudflareStorage || !current?.settings.storage?.connectionId || id !== current.settings.storage.connectionId) {
      throw new StorageProblem("This computer isn't connected to that bucket.");
    }
    const { configured, connection } = await readMarketStorage(current, options.marketplaceFetch);
    if (!configured) throw new StorageProblem("Traice Market can't confirm disconnection right now. To stop access locally, disconnect this computer.");
    if (connection?.connectionId === id) {
      throw new StorageProblem("Disconnect the bucket on Traice Market first, then return here.");
    }
    await host.recorder.stop();
    await host.forgetCloudflareStorage();
    await reload();
    return context.json({ ok: true });
  }));

  app.post("/api/storage", (context) => changeSetup(async () => {
    if ((await loadComputer())?.settings.storage?.connectionId) {
      throw new StorageProblem("Disconnect your Cloudflare bucket on Traice Market and in Traicer first.");
    }
    const form = await readBody(context.req.raw) as StorageForm;
    const details = parseStorageDetails(
      Object.fromEntries(Object.entries(form).map(([name, value]) => [name, typeof value === "string" ? value : undefined]))
    );
    await checkStorage(details);
    await host.saveStorage(details);
    await reload();
    // The key works, so storage is connected even if the recorder has trouble starting.
    void restartRecorder().catch(() => undefined);
    return context.json({ ok: true });
  }));

  app.post("/api/save", async (context) => {
    const { action, allowed } = await readBody(context.req.raw);
    if (action === "pause") saver.pause();
    else if (action === "stop") saver.stop();
    else {
      await connectedComputer();
      if (changingSetup) throw new AppProblem("busy", "Wait for the account or storage change to finish.", 409);
      if (action === "resume" || action === "retry") {
        if (action === "retry") saver.retry();
        else saver.resume();
        return context.json(saver.status());
      }
      if (allowed !== true) {
        throw new AppProblem("not_confirmed", "Confirm that you're allowed to sell this work first.", 409);
      }
      if (state.chats.totals().selected === 0) throw new AppProblem("nothing", "Choose some chats first.", 409);
      state.saveSetting("app.confirmed_rights_at", new Date().toISOString());
      saver.start();
    }
    return context.json(saver.status());
  });

  app.get("/api/traces", async (context) => context.json(await traces.list(
    wholeNumber(context.req.query("limit"), 50, PAGE_LIMIT) || 1,
    wholeNumber(context.req.query("offset"), 0, Number.MAX_SAFE_INTEGER),
    oneOf(context.req.query("provenance"), TRACE_PROVENANCES)
  )));
  const traceId = (context: Context): string => {
    const id = context.req.param("id") ?? "";
    if (!TRACE_ID.test(id)) throw new AppProblem("gone", "That trace isn't here any more.", 404);
    return id;
  };
  const orUnavailable = async <T>(work: Promise<T>, message: string): Promise<T> => {
    try {
      return await work;
    } catch {
      throw new AppProblem("unavailable", message, 409);
    }
  };
  app.get("/api/traces/:id", async (context) =>
    context.json(await orUnavailable(
      traces.view(await connectedComputer(), traceId(context)),
      "Traicer couldn't open this trace. Check that your storage is working."
    )));
  app.get("/api/traces/:id/compare", async (context) =>
    context.json(await orUnavailable(
      traces.compare(await connectedComputer(), traceId(context)),
      "Traicer couldn’t compare this chat. Check your storage connection and try again."
    )));
  app.get("/api/traces/:id/file", async (context) =>
    context.json(await orUnavailable(
      traces.read(await connectedComputer(), traceId(context)),
      "Traicer couldn't open this trace. Check that your storage is working."
    )));
  app.post("/api/traces/:id/delete", async (context) => {
    await orUnavailable(
      traces.delete(await connectedComputer(), traceId(context)),
      "Traicer couldn't delete this trace everywhere. Check your connection, then try again."
    );
    return context.json({ ok: true });
  });

  app.post("/api/recorder", async (context) => {
    const { action } = await readBody(context.req.raw);
    await connectedComputer();
    if (changingSetup) throw new AppProblem("busy", "Wait for the account or storage change to finish.", 409);
    const actions = {
      pause: recorder.pause,
      resume: recorder.resume,
      start: recorder.start,
      stop: recorder.stop,
    } as const;
    const name = oneOf(action, ["pause", "resume", "start", "stop"] as const);
    if (!name) throw new AppProblem("invalid", "Traicer can't do that.");
    await orUnavailable(Promise.resolve(actions[name]()), "The recorder didn't answer. Try again in a moment.");
    return context.json(await recorder.status());
  });

  app.post("/api/recorder/command", async (context) => {
    const tool = oneOf((await readBody(context.req.raw)).tool, [...RECORDED_TOOLS, "other"] as const);
    if (!host.desktop || !tool) throw new AppProblem("invalid", "Traicer can't do that.");
    const { secrets } = await connectedComputer();
    return context.json({
      command: await orUnavailable(recorder.command(tool, scopeFrom(secrets.vaultKey)), "Turn recording on first, then try again."),
    });
  });

  app.get("/api/requests", async (context) =>
    context.json({
      requests: await orUnavailable(recorder.requests(), "Turn recording on to see what buyers asked for."),
    }));
  app.post("/api/requests/:id", async (context) => {
    const id = context.req.param("id");
    const { action } = await readBody(context.req.raw);
    if (!REQUEST_ID.test(id)) throw new AppProblem("gone", "That request isn't open any more.", 404);
    const actions = { agree: recorder.agree, choose: recorder.chooseTraces, deliver: recorder.deliver } as const;
    const name = oneOf(action, ["agree", "choose", "deliver"] as const);
    if (!name) throw new AppProblem("invalid", "Traicer can't do that.");
    try {
      await actions[name](id);
    } catch (error) {
      // The recorder words these for people. They never hold anything from a trace.
      throw new AppProblem("refused", error instanceof Error ? error.message : "Try again.", 409);
    }
    return context.json({ ok: true });
  });

  app.post("/api/sign-in", (context) => changeSetup(async () => {
    const { action, returnTo } = await readBody(context.req.raw);
    if (signIn.status().phase === "finishing") throw new AppProblem("busy", "Traicer is finishing sign-in.", 409);
    if (action === "cancel") {
      signIn.cancel();
      return context.json(signIn.status());
    }
    let current = await loadComputer();
    if (!current && host.prepareIdentity) {
      await orUnavailable(host.prepareIdentity(), "Traicer couldn’t protect its keys on this computer. Try again and follow the security prompt.");
      current = await reload();
    }
    if (!current) throw new AppProblem("no_storage", "Traicer couldn't prepare this computer for sign-in.", 409);
    if (current.settings.storage?.connectionId) throw new StorageProblem("Disconnect this computer before signing in again.");
    const url = await signIn.start(current, origin(), returnTo === "earnings" ? "earnings" : "storage");
    if (host.desktop) host.openInBrowser(url);
    return context.json({ ...signIn.status(), url });
  }));
  app.post("/api/sign-out", (context) => changeSetup(async () => {
    if (signIn.status().phase === "finishing") throw new AppProblem("busy", "Traicer is finishing sign-in.", 409);
    const current = await loadComputer();
    if (current?.settings.storage?.connectionId) {
      await host.recorder.stop();
      await host.forgetCloudflareStorage?.();
    }
    await host.forgetAccount();
    signIn.cancel();
    account = undefined;
    if (hasStorage(await reload())) void restartRecorder().catch(() => undefined);
    return context.json({ ok: true });
  }));

  app.get("/api/settings", async (context) => {
    const current = await loadComputer();
    const settings: AppSettings = {
      agentInstructions: agentInstructions(current),
      cache: await traces.cacheStats(),
      ...(host.desktop ? { desktop: await host.desktop.read() } : {}),
      folder: options.directory,
      words: state.chats.words(),
    };
    return context.json(settings);
  });
  app.post("/api/settings", async (context) => {
    const body = await readBody(context.req.raw);
    if (body.clearCache === true) await traces.clearCache();
    const setting = oneOf(body.agentInstructions, AGENT_INSTRUCTIONS_SETTINGS);
    if (setting) {
      await connectedComputer();
      await host.saveAgentInstructions(setting);
      await reload();
      if ((await recorder.status()).state !== "off") await restartRecorder();
    }
    if (host.desktop) {
      if (typeof body.opensAtLogin === "boolean") await host.desktop.setOpensAtLogin(body.opensAtLogin);
      if (typeof body.certificateTrusted === "boolean") {
        await orUnavailable(host.desktop.setCertificateTrusted(body.certificateTrusted), "Your computer didn't allow that change.");
      }
    }
    return context.json({ ok: true });
  });
  app.post("/api/update", async (context) => {
    if (!host.desktop) throw new AppProblem("invalid", "Update Traicer the way you installed it.");
    const { action } = await readBody(context.req.raw);
    if (action === "install") {
      await orUnavailable(host.desktop.installUpdate(), "The update couldn't be installed. Try again later.");
      return context.json({ available: false });
    }
    return context.json(await orUnavailable(host.desktop.checkForUpdate(), "Traicer couldn't check for updates. Try again later."));
  });

  app.post("/api/link", async (context) => {
    const { name } = await readBody(context.req.raw);
    const url = typeof name === "string" && Object.hasOwn(LINKS, name) ? LINKS[name as LinkName] : undefined;
    const next = name === "nextStep" ? account?.nextUrl : undefined;
    if (!url && !next) throw new AppProblem("invalid", "That link doesn't exist.");
    host.openInBrowser(url ?? next!);
    return context.json({ ok: true });
  });

  app.notFound((context) => context.json({ code: "not_found", message: "Not found" }, 404));

  const server = Bun.serve({
    error: () => new Response("Something went wrong", { status: 500 }),
    fetch: async (request, listener) => {
      const port = listener.port!;
      const url = new URL(request.url);
      const problem = addressProblem(request, port);
      // Only the two state-checked return pages can be opened from another site.
      const isReturn = problem === "origin" && request.method === "GET"
        && (url.pathname === RETURN_PATH || url.pathname === STORAGE_RETURN_PATH)
        && request.headers.get("origin") === null && request.headers.get("sec-fetch-mode") === "navigate";
      const response = problem && !isReturn
        ? new Response("Forbidden", { status: 403 })
        : await app.fetch(request);
      if (!problem) lastUsedAt = Date.now();
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value);
      return response;
    },
    hostname: "127.0.0.1",
    idleTimeout: 255,
    maxRequestBodySize: MAX_UPLOAD_BYTES,
    port: 0,
  });

  const tidy = setInterval(() => {
    library.tidy();
    void traces.purge().catch(() => undefined);
  }, TIDY_MS);

  return {
    close: async (): Promise<void> => {
      clearInterval(tidy);
      await server.stop(true);
      await saver.close();
      await library.close();
      state.close();
    },
    /** For closing itself when nobody has used it for a while. Never in the middle of work. */
    isIdleSince: (): number | undefined =>
      saver.status().state === "running" || library.checkStatus().state === "running" || library.scanStatus().isRunning
        ? undefined
        : lastUsedAt,
    openerSecret: access.openerSecret,
    port: server.port!,
    windowUrl: (): string => `${origin()}/#ticket=${access.createTicket()}`,
  };
};

export type LocalApp = ReturnType<typeof startLocalApp>;
