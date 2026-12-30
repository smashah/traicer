import { base64UrlToBytes, decryptTraceEnvelope, signBytes } from "@traice/crypto";
import type { CanonicalTrace, TraceProvenance } from "@traice/domain";
import { createMarketplaceClient, type MarketplaceFetch } from "@traice/marketplace-client";
import { canonicalBytes } from "@traice/privacy-pipeline";
import { createPlaintextTraceCache, createTraceReader } from "@traice/trace-reader";

import type { OperationalState } from "./chats";
import type { SavedTracePage, SavedTraceView } from "./contract";
import type { Computer } from "./host";
import { partText } from "./preview";
import { objectStoreFor } from "./saver";

const isMissing = (error: unknown): boolean =>
  error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound");

export const createSavedTraces = (options: {
  readonly cacheDirectory: string;
  readonly marketplaceFetch?: MarketplaceFetch;
  readonly state: OperationalState;
}) => {
  const { state } = options;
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
    list: (limit: number, offset: number, provenance?: TraceProvenance): SavedTracePage => {
      const traces = state.traceInventory({ limit, offset, ...(provenance ? { provenance } : {}) });
      const projects = state.chats.projectsOf(traces.map(({ traceId }) => traceId));
      return {
        total: state.traceTotal(provenance),
        traces: traces.map((trace) => {
          const project = projects.get(trace.traceId);
          return {
            capturedAt: trace.capturedAt,
            ...(trace.client ? { client: trace.client } : {}),
            isOnTraice: trace.state === "committed",
            ...(project ? { project } : {}),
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
