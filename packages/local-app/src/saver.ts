import { createCaptureEngine, type MarketplaceManifestSink, resignPendingManifests } from "@traice/capture-core";
import { ChatProblem, createPause } from "@traice/chat-history";
import { base64UrlToBytes } from "@traice/crypto";
import { type AgentInstructionsSetting, type CapturePolicyV1, OTEL_GENAI_PIPELINE_VERSION } from "@traice/domain";
import { createMarketplaceManifestClient, type MarketplaceFetch } from "@traice/marketplace-client";
import type { FoundChatRow } from "@traice/state-sqlite";
import { createS3CompatibleObjectStore } from "@traice/storage-s3";

import type { ChatLibrary, OperationalState } from "./chats";
import type { SaveStatus } from "./contract";
import { type Computer, hasStorage } from "./host";

const AT_ONCE = 3;
const QUEUE_GROUP = 40;
const STORAGE_FAILURES_BEFORE_PAUSE = 3;
const SEND_EVERY = 50;
const MINIMUM_ALIAS_LENGTH = 8;

type Storage = ReturnType<typeof createS3CompatibleObjectStore>;

export const objectStoreFor = (computer: Computer, state?: OperationalState): Storage => {
  const { secrets, settings: { storage } } = computer;
  const access = storage.connectionId
    ? secrets.marketplaceCredential && {
        apiBaseUrl: computer.settings.marketplace.apiBaseUrl,
        connectionId: storage.connectionId,
        credential: secrets.marketplaceCredential,
      }
    : secrets.storage;
  if (!access) throw new Error("Storage isn't connected");
  return createS3CompatibleObjectStore({
    addressingStyle: storage.addressingStyle,
    bucket: storage.bucket,
    endpoint: storage.endpoint,
    prefix: storage.prefix,
    signingRegion: storage.signingRegion,
    storageCapabilityProfileId: `s3-compatible:${storage.provider}`,
  }, access, state?.multipartJournal);
};

const importPolicy = (computer: Computer): CapturePolicyV1 => ({
  allowedMethods: ["POST"],
  allowedPaths: [],
  capturePolicyId: computer.settings.marketplace.recordingRules?.capturePolicyId ?? "strict-default",
  pipelineVersion: OTEL_GENAI_PIPELINE_VERSION,
  policyVersion: computer.settings.marketplace.recordingRules?.policyVersion ?? "1",
  redactionProfile: "strict-default",
  schema: "traice.capture-policy/1",
  successfulResponsesOnly: true,
});

/** Sends every summary that is waiting. Does nothing without an account. */
export const sendSummaries = async (
  state: OperationalState,
  computer: Computer,
  send?: MarketplaceFetch
): Promise<number> => {
  const { recordingRules } = computer.settings.marketplace;
  if (!computer.secrets.marketplaceCredential || !recordingRules) return 0;
  await resignPendingManifests(state, {
    ...recordingRules,
    deviceId: computer.settings.device.id,
    signingPrivateKey: computer.secrets.signingPrivateKey,
  });
  return state.reconcile(createMarketplaceManifestClient({
    apiBaseUrl: computer.settings.marketplace.apiBaseUrl,
    credential: computer.secrets.marketplaceCredential,
    ...(send ? { fetch: send } : {}),
  }));
};

/** Saves chosen chats: encrypted into the seller's own storage, one at a time in the queue's order. */
export const createSaver = (options: {
  readonly agentInstructions: (computer: Computer) => AgentInstructionsSetting;
  readonly computer: () => Promise<Computer | undefined>;
  readonly library: ChatLibrary;
  readonly marketplaceFetch?: MarketplaceFetch;
  /** Tells the recorder there is something new, so the totals on Traice are updated. */
  readonly onFinished: () => Promise<void>;
  readonly openStorage?: (computer: Computer, state: OperationalState) => Pick<Storage, "deleteEnvelope" | "putEnvelope">;
  readonly state: OperationalState;
}) => {
  const { library, state } = options;
  const { chats } = state;
  let status: SaveStatus = { alreadyRecorded: 0, done: 0, failed: 0, saved: 0, state: "idle", total: 0 };
  let running: Promise<void> | undefined;
  let sending = Promise.resolve();

  const send = (computer: Computer): Promise<void> => {
    sending = sending
      .then(async () => {
        await sendSummaries(state, computer, options.marketplaceFetch);
      })
      // They stay in the outbox and go out with the next save or restart.
      .catch(() => undefined);
    return sending;
  };

  const run = async (): Promise<void> => {
    const computer = await options.computer();
    if (!hasStorage(computer)) {
      status = { ...status, pauseReason: "storage", state: "paused" };
      return;
    }
    const storage = options.openStorage?.(computer, state) ?? objectStoreFor(computer, state);
    const outbox: MarketplaceManifestSink = {
      submit: async ({ idempotencyKey, manifests }) => {
        for (const signed of manifests) state.queueManifest(idempotencyKey, signed);
      },
    };
    const { bucketAlias } = computer.settings.storage;
    const engine = createCaptureEngine({
      agentInstructions: options.agentInstructions(computer),
      bucketAlias: bucketAlias.length < MINIMUM_ALIAS_LENGTH ? `seller-${bucketAlias}` : bucketAlias,
      deviceId: computer.settings.device.id,
      policy: importPolicy(computer),
      signerKeyId: computer.settings.device.signerKeyId,
      signingPrivateKey: computer.secrets.signingPrivateKey,
      wrappingKey: base64UrlToBytes(computer.secrets.vaultKey),
    }, storage, outbox, {
      encrypted: ({ canonicalHash, ciphertextHash, traceId }) => state.recordEncrypted(traceId, canonicalHash, ciphertextHash),
      failed: ({ code, stage, traceId }) => state.recordFailure(traceId, stage, code),
      manifestPending: ({ clientManifestId, traceId }) => state.recordManifestPending(traceId, clientManifestId),
      observed: ({ capturedAt, traceId, ...context }) => state.recordObserved(traceId, capturedAt, context),
    });

    let storageFailures = 0;
    const saveOne = async (row: FoundChatRow): Promise<void> => {
      // What a save that was cut short left behind.
      for (const unfinished of chats.unfinishedImports(row.chatKey)) {
        if (unfinished.ciphertextHash) await storage.deleteEnvelope(unfinished.ciphertextHash).catch(() => undefined);
        chats.forgetUnfinishedImport(unfinished.traceId);
      }
      const chat = await library.read(row);
      if (library.matchOlderRecordings(row, chat)) {
        chats.setSaveState(row.chatKey, null);
        status = { ...status, alreadyRecorded: status.alreadyRecorded + 1 };
        return;
      }
      await engine.importChat(chat, {
        chatKey: row.chatKey,
        pause: createPause(),
        removeText: library.wordsFor(row.chatKey),
      });
      chats.setSaveState(row.chatKey, null, { traceId: chat.traceId });
      status = { ...status, saved: status.saved + 1 };
      storageFailures = 0;
      if (status.saved % SEND_EVERY === 0) void send(computer);
    };

    // Looking through thousands of queued chats for each next one is slow, so keep a few ready.
    const ready: FoundChatRow[] = [];
    const next = (): FoundChatRow | undefined => {
      if (ready.length === 0) ready.push(...chats.nextQueued(QUEUE_GROUP));
      return ready.shift();
    };
    const worker = async (): Promise<void> => {
      while (status.state === "running") {
        const queued = next();
        if (!queued) return;
        // It can have been taken off the queue since it was made ready.
        const row = chats.get(queued.chatKey);
        if (!row) continue;
        if (row.status !== "queued" && row.status !== "saved" && row.status !== "recorded") continue;
        chats.setSaveState(row.chatKey, "saving");
        // It may have been recorded live, or saved, since it was chosen.
        if (row.status === "recorded" || row.status === "saved") {
          chats.setSaveState(row.chatKey, null);
          status = { ...status, alreadyRecorded: status.alreadyRecorded + 1, done: status.done + 1 };
          continue;
        }
        try {
          await saveOne(row);
        } catch (error) {
          if (error instanceof ChatProblem) {
            chats.setSaveState(row.chatKey, "failed", { failureCode: error.code });
            status = { ...status, failed: status.failed + 1 };
          } else {
            storageFailures += 1;
            if (storageFailures >= STORAGE_FAILURES_BEFORE_PAUSE) {
              // The storage is down, not this chat. Keep its place and stop trying.
              chats.setSaveState(row.chatKey, "queued");
              status = { ...status, pauseReason: "storage", state: "paused" };
              return;
            }
            chats.setSaveState(row.chatKey, "failed", { failureCode: "storage" });
            status = { ...status, failed: status.failed + 1 };
          }
        }
        status = { ...status, done: status.done + 1 };
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    if (status.state === "running") status = { ...status, state: "idle" };
    if (status.saved > 0) {
      await send(computer);
      await options.onFinished().catch(() => undefined);
    }
  };

  const begin = (): void => {
    const waiting = chats.totals().queued;
    if (waiting === 0 || status.state === "running") return;
    const { pauseReason: _pauseReason, ...going } = status;
    status = { ...going, state: "running", total: status.done + waiting };
    const earlier = running;
    running = (async () => {
      await earlier;
      await run();
    })().catch(() => {
      state.recordEvent("history.save_failed", { safeErrorCode: "could_not_start" });
      status = { ...status, pauseReason: "storage", state: "paused" };
    });
  };
  const fresh = (): void => {
    status = { alreadyRecorded: 0, done: 0, failed: 0, saved: 0, startedAt: Date.now(), state: "idle", total: 0 };
  };

  chats.requeueInterrupted();
  // Anything still queued was being saved when Traicer closed. The person carries on when they choose.
  const left = chats.totals().queued;
  if (left > 0) status = { ...status, pauseReason: "asked", state: "paused", total: left };

  return {
    close: async (): Promise<void> => {
      if (status.state === "running") status = { ...status, state: "paused" };
      await running;
      await sending;
    },
    pause: (): void => {
      if (status.state === "running") status = { ...status, pauseReason: "asked", state: "paused" };
    },
    resume: begin,
    retry: (): number => {
      const again = chats.retryFailed();
      if (status.state === "idle") fresh();
      begin();
      return again;
    },
    /** Queues what is chosen. Chosen chats that are added later join the same run. */
    start: (): number => {
      if (status.state === "idle") fresh();
      const queued = chats.queueSelected();
      if (status.state === "running") status = { ...status, total: status.total + queued };
      else begin();
      return queued;
    },
    status: (): SaveStatus => status,
    stop: (): number => {
      const stopped = chats.stopQueue();
      status = { ...status, state: "idle" };
      return stopped;
    },
  };
};

export type Saver = ReturnType<typeof createSaver>;
