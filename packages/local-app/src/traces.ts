import { createPause } from "@traice/chat-history";
import { base64UrlToBytes, decryptTraceEnvelope, signBytes } from "@traice/crypto";
import type { CanonicalTrace, TraceProvenance } from "@traice/domain";
import { createMarketplaceClient, type MarketplaceFetch } from "@traice/marketplace-client";
import { canonicalBytes, canonicalJson, createChatRedactor } from "@traice/privacy-pipeline";
import { createPlaintextTraceCache, createTraceReader } from "@traice/trace-reader";

import type { ChatLibrary, OperationalState } from "./chats";
import type { SavedChange, SavedComparison, SavedTracePage, SavedTraceView } from "./contract";
import type { Computer } from "./host";
import { lineUp, markSegments, partText } from "./preview";
import { objectStoreFor } from "./saver";

const isMissing = (error: unknown): boolean =>
  error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound");

export const createSavedTraces = (options: {
  readonly cacheDirectory: string;
  readonly library: ChatLibrary;
  readonly marketplaceFetch?: MarketplaceFetch;
  readonly state: OperationalState;
}) => {
  const { library, state } = options;
  const cache = createPlaintextTraceCache({ directory: options.cacheDirectory });

  const read = async (computer: Computer, traceId: string): Promise<CanonicalTrace> => {
    const reader = createTraceReader({
      cache,
      getEnvelope: objectStoreFor(computer).getEnvelope,
      resolveTrace: async (selector) => state.ownerTrace(selector, computer.settings.storage.prefix),
      wrappingKey: base64UrlToBytes(computer.secrets.vaultKey),
    });
    return (await reader.read(traceId)).trace;
  };

  return {
    cacheStats: cache.stats,
    clearCache: cache.clear,
    compare: async (computer: Computer, traceId: string): Promise<SavedComparison> => {
      const key = state.chats.importedChatKeys([traceId]).get(traceId);
      const row = key ? state.chats.get(key) : undefined;
      if (!row) return { status: "missing" };
      const { span, traice } = await read(computer, traceId);
      if (traice.provenance !== "imported_transcript") return { status: "missing" };
      // Read fresh through the same local readers as review. A cached preview may
      // predate an edit, and its redactions may differ from the saved copy.
      const chat = await library.read(row).catch(() => undefined);
      if (!chat) return { status: "missing" };
      const saved = span.attributes["gen_ai.input.messages"] ?? [];
      if (chat.source !== traice.client || chat.endedAt !== traice.capturedAt || saved.length !== chat.messages.length) {
        return { status: "changed" };
      }
      const redactor = createChatRedactor(library.wordsFor(row.chatKey));
      const pause = createPause();
      const changes: SavedChange[] = [];
      let index = 0;
      for (const [position, message] of chat.messages.entries()) {
        const stored = saved[position]!;
        // Verify alignment with the full saved messages, including roles and tool calls.
        // Never substitute a new redaction for the text that actually went into storage.
        if (canonicalJson(redactor.redact(message).message) !== canonicalJson(stored)) return { status: "changed" };
        for (const [partIndex, part] of stored.parts.entries()) {
          const source = message.parts[partIndex]!;
          if (canonicalJson(source) !== canonicalJson(part)) {
            const before = partText(source);
            const text = partText(part);
            if (before !== text) {
              const after = markSegments(text);
              changes.push({ index, before: lineUp(before, after), after });
            }
          }
          index++;
        }
        await pause();
      }
      return { status: "available", changes };
    },
    /** Deletes the encrypted copy, then its summary: from Traice too, if it was ever sent. */
    delete: async (computer: Computer, traceId: string): Promise<void> => {
      const trace = state.savedTrace(traceId);
      if (!trace) throw new Error("That trace isn't here any more");
      const storage = objectStoreFor(computer);
      const canonical = await storage.getEnvelope(trace.ciphertextHash)
        .then((envelope) => decryptTraceEnvelope({ envelope, wrappingKey: base64UrlToBytes(computer.secrets.vaultKey) }))
        .catch((error: unknown) => {
          // An earlier try can have deleted it already.
          if (isMissing(error)) return undefined;
          throw error;
        });
      const heldBack = canonical
        ? (JSON.parse(new TextDecoder().decode(canonical)) as CanonicalTrace).traice.withheld?.agentInstructions.ciphertextHash
        : undefined;
      if (heldBack) await storage.deleteEnvelope(heldBack);
      await storage.deleteEnvelope(trace.ciphertextHash);
      if (trace.isOnTraice && trace.clientManifestId) {
        const payload = {
          clientManifestId: trace.clientManifestId,
          deviceId: computer.settings.device.id,
          reason: "The seller deleted this trace in Traicer",
          tombstonedAt: new Date().toISOString(),
        };
        await createMarketplaceClient({
          apiBaseUrl: computer.settings.marketplace.apiBaseUrl,
          ...(computer.secrets.marketplaceCredential ? { credential: computer.secrets.marketplaceCredential } : {}),
          ...(options.marketplaceFetch ? { fetch: options.marketplaceFetch } : {}),
        }).tombstoneManifest({
          ...payload,
          signature: await signBytes(computer.secrets.signingPrivateKey, canonicalBytes(payload)),
        });
      }
      state.tombstoneTrace(traceId, trace.clientManifestId ?? traceId, "seller_requested");
      await cache.remove(trace.ciphertextHash);
    },
    list: async (limit: number, offset: number, provenance?: TraceProvenance): Promise<SavedTracePage> => {
      const traces = state.traceInventory({ limit, offset, savedOnly: true, ...(provenance ? { provenance } : {}) });
      const counts = state.savedCounts();
      const ids = traces.map(({ traceId }) => traceId);
      const projects = state.chats.projectsOf(ids);
      const keys = state.chats.importedChatKeys(ids);
      const local = keys.size ? (await library.list({ chatKeys: [...keys.values()] }, limit, 0)).chats : [];
      const titles = new Map(local.map((chat) => [chat.chatKey, chat.title]));
      return {
        total: provenance ? counts[provenance] : counts.imported_transcript + counts.provider_exchange,
        traces: traces.map((trace) => {
          const project = projects.get(trace.traceId);
          const title = titles.get(keys.get(trace.traceId) ?? "");
          return {
            capturedAt: trace.capturedAt,
            ...(trace.client ? { client: trace.client } : {}),
            isOnTraice: trace.state === "committed",
            ...(project ? { project } : {}),
            ...(title ? { title } : {}),
            provenance: trace.provenance,
            state: trace.state,
            traceId: trace.traceId,
          };
        }),
      };
    },
    purge: cache.purge,
    read,
    view: async (computer: Computer, traceId: string): Promise<SavedTraceView> => {
      const { span: { attributes }, traice } = await read(computer, traceId);
      const messages = [
        ...(attributes["gen_ai.input.messages"] ?? []),
        ...(attributes["gen_ai.output.messages"] ?? []),
      ];
      return {
        capturedAt: traice.capturedAt,
        messages: messages.flatMap((message) =>
          message.parts.map((part) => ({
            ...(part.type === "tool_call" ? { name: String(part.name) } : {}),
            role: part.type === "tool_call"
              ? "tool_call" as const
              : part.type === "tool_call_response" ? "tool" as const : message.role === "assistant" ? "assistant" as const : "user" as const,
            text: partText(part),
          }))
        ),
        model: attributes["gen_ai.request.model"],
        provenance: traice.provenance,
        removed: traice.redaction.replacements,
      };
    },
  };
};
