import { bytesToBase64Url, generateDeviceSigningKeyPair } from "@traice/crypto";
import type { Computer, ComputerSettings, StorageDetails } from "@traice/local-app";

import type { Native } from "./native";

const DEFAULT_API = "https://api.traice.market";
export const ADAPTERS: ComputerSettings["capture"]["adapters"] = [
  { allowedPaths: ["/v1/messages"], provider: "anthropic", upstreamOrigin: "https://api.anthropic.com" },
  { allowedPaths: ["/v1/chat/completions", "/v1/responses"], provider: "openai", upstreamOrigin: "https://api.openai.com" },
];

export interface DesktopSettings extends ComputerSettings {
  /** For tools set up against an earlier version, and for the proxy. It works like a password. */
  readonly capability: string;
  readonly client: string;
}

export interface DesktopComputer extends Computer {
  readonly settings: DesktopSettings;
}

/** What version 0.7 and earlier kept. */
interface SettingsV1 {
  readonly adapterCapability: string;
  readonly bucket: string;
  readonly bucketAlias: string;
  readonly capturePolicyId: string;
  readonly client: string;
  readonly deviceId: string;
  readonly endpoint: string;
  readonly marketplaceApi: string;
  readonly marketplaceConnected?: boolean;
  readonly policyAllowedPaths: readonly string[];
  readonly policyVersion: string;
  readonly prefix: string;
  readonly provider: string;
  readonly publicKey: string;
  readonly region: string;
  readonly signerKeyId: string;
  readonly storageAccessKeyId: string;
}

interface StorageAccess {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

const fromV1 = (old: SettingsV1): DesktopSettings => ({
  capability: old.adapterCapability,
  // Its agreed rules name one provider. Both are used once the account is connected again.
  capture: {
    adapters: old.marketplaceConnected ? ADAPTERS.filter(({ provider }) => provider === old.provider) : ADAPTERS,
  },
  client: old.client,
  device: { id: old.deviceId, signerKeyId: old.signerKeyId, signingPublicKey: old.publicKey },
  marketplace: {
    apiBaseUrl: old.marketplaceApi,
    ...(old.marketplaceConnected
      ? { recordingRules: { capturePolicyId: old.capturePolicyId, policyVersion: old.policyVersion } }
      : {}),
  },
  storage: {
    addressingStyle: "path",
    bucket: old.bucket,
    bucketAlias: old.bucketAlias,
    endpoint: old.endpoint,
    prefix: old.prefix,
    provider: "existing-s3",
    signingRegion: old.region,
  },
});

/**
 * This computer's settings and secrets, in the system's password store. Settings
 * from an earlier version are read as they are and written in the new form the
 * first time something changes, so its keys, and everything saved with them, carry on.
 */
export const createDesktopSettings = (native: Native) => {
  let known: Promise<DesktopComputer | undefined> | undefined;
  let version = 0;

  const read = async (): Promise<DesktopComputer | undefined> => {
    const current = await native.ask("vault_read", "settings-v2");
    const old = current ? undefined : await native.ask("vault_read", "capture-config-v1");
    if (!current && !old) return undefined;
    const settings = current ? JSON.parse(current) as DesktopSettings : fromV1(JSON.parse(old!) as SettingsV1);
    const [signingPrivateKey, vaultKey, marketplaceCredential, access] = [
      await native.ask("vault_read", "device-signing-private-key"),
      await native.ask("vault_read", "trace-wrapping-key"),
      await native.ask("vault_read", "marketplace-credential"),
      await native.ask("vault_read", "storage-access-v2"),
    ];
    if (!signingPrivateKey || !vaultKey) throw new Error("Traicer's own keys are missing");
    let storage = access ? JSON.parse(access) as StorageAccess : undefined;
    if (!storage && old) {
      const secretAccessKey = await native.ask("vault_read", "storage-secret-access-key");
      const { storageAccessKeyId } = JSON.parse(old) as SettingsV1;
      if (secretAccessKey) storage = { accessKeyId: storageAccessKeyId, secretAccessKey };
    }
    return {
      secrets: {
        ...(marketplaceCredential ? { marketplaceCredential } : {}),
        signingPrivateKey,
        ...(storage ? { storage } : {}),
        vaultKey,
      },
      settings,
    };
  };

  const load = (): Promise<DesktopComputer | undefined> => {
    known ??= read().catch((error: unknown) => {
      known = undefined;
      throw error;
    });
    return known;
  };
  const current = async (): Promise<DesktopComputer> => {
    const computer = await load();
    if (!computer) throw new Error("Nothing is set up yet");
    return computer;
  };
  const saveSettings = async (change: (settings: DesktopSettings) => DesktopSettings): Promise<void> => {
    const { secrets, settings } = await current();
    // An older version kept the storage key in two places. Keep it readable in the new form.
    if (secrets.storage) {
      await native.ask("vault_write", { key: "storage-access-v2", value: JSON.stringify(secrets.storage) });
    }
    await native.ask("vault_write", { key: "settings-v2", value: JSON.stringify(change(settings)) });
    known = undefined;
    version += 1;
  };

  return {
    forgetAccount: async (): Promise<void> => {
      await native.ask("vault_write", { key: "marketplace-credential", value: null });
      await saveSettings(({ marketplace: { apiBaseUrl }, ...settings }) => ({ ...settings, marketplace: { apiBaseUrl } }));
    },
    load,
    saveAccount: async (account: { readonly credential: string; readonly deviceId: string }): Promise<void> => {
      await native.ask("vault_write", { key: "marketplace-credential", value: account.credential });
      await saveSettings(({ marketplace: { apiBaseUrl }, ...settings }) => ({
        ...settings,
        capture: { adapters: ADAPTERS },
        device: { ...settings.device, id: account.deviceId },
        marketplace: { apiBaseUrl },
      }));
    },
    saveSettings,
    saveStorage: async (details: StorageDetails): Promise<void> => {
      const { accessKeyId, bucket, endpoint, region, secretAccessKey, sessionToken } = details;
      const place = { addressingStyle: "path" as const, bucket, endpoint, signingRegion: region };
      const existing = await load();
      if (!existing) {
        const keys = await generateDeviceSigningKeyPair();
        const random = () => bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
        // The keys go first: settings that name a key nobody has would be worse than none.
        await native.ask("vault_write", { key: "device-signing-private-key", value: keys.privateKey });
        await native.ask("vault_write", { key: "trace-wrapping-key", value: random() });
        const settings: DesktopSettings = {
          capability: random(),
          capture: { adapters: ADAPTERS },
          client: "unknown",
          device: { id: crypto.randomUUID(), signerKeyId: keys.keyId, signingPublicKey: keys.publicKey },
          marketplace: { apiBaseUrl: process.env.TRAICER_MARKETPLACE_URL ?? DEFAULT_API },
          storage: { ...place, bucketAlias: "seller-storage", prefix: "traices/", provider: "existing-s3" },
        };
        await native.ask("vault_write", { key: "settings-v2", value: JSON.stringify(settings) });
      } else {
        await saveSettings((settings) => ({ ...settings, storage: { ...settings.storage, ...place } }));
      }
      await native.ask("vault_write", {
        key: "storage-access-v2",
        value: JSON.stringify({ accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }),
      });
      known = undefined;
      version += 1;
    },
    stamp: (): string => String(version),
  };
};

export type DesktopSettingsStore = ReturnType<typeof createDesktopSettings>;
