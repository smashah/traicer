import type { AgentInstructionsSetting } from "@traice/domain";

import type { StorageDetails } from "./storage-details";

/** What this computer is set up with. Nothing secret. */
export interface ComputerSettings {
  readonly capture: {
    readonly adapters: readonly {
      readonly allowedPaths: readonly string[];
      readonly provider: "anthropic" | "openai";
      readonly upstreamOrigin: string;
    }[];
  };
  readonly device: {
    readonly id: string;
    readonly signerKeyId: string;
    readonly signingPublicKey: string;
  };
  readonly marketplace: {
    readonly apiBaseUrl: string;
    readonly recordingRules?: { readonly capturePolicyId: string; readonly policyVersion: string };
  };
  readonly privacy?: { readonly agentInstructions?: AgentInstructionsSetting };
  readonly storage: {
    readonly addressingStyle: "path" | "virtual_hosted";
    readonly bucket: string;
    readonly bucketAlias: string;
    readonly endpoint: string;
    readonly prefix: string;
    readonly provider: string;
    readonly signingRegion: string;
  };
}

export interface ComputerSecrets {
  readonly marketplaceCredential?: string;
  readonly signingPrivateKey: string;
  readonly storage?: {
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
  };
  readonly vaultKey: string;
}

export interface Computer {
  readonly secrets: ComputerSecrets;
  readonly settings: ComputerSettings;
}

export interface RecorderConnection {
  readonly controlBaseUrl: string;
  readonly controlToken: string;
  /** Where a coding tool's calls go to be recorded. */
  readonly gatewayBaseUrl?: string;
  /** For tools that can't be pointed at another address. It holds a password. */
  readonly proxyUrl?: string;
}

/** Things only the desktop app can do. */
export interface DesktopControls {
  readonly checkForUpdate: () => Promise<{ readonly available: boolean; readonly version?: string }>;
  readonly installUpdate: () => Promise<void>;
  readonly read: () => Promise<{ readonly certificateTrusted: boolean; readonly opensAtLogin: boolean }>;
  readonly setCertificateTrusted: (isTrusted: boolean) => Promise<void>;
  readonly setOpensAtLogin: (opens: boolean) => Promise<void>;
}

/**
 * Where the app keeps settings and secrets. The command line uses files that
 * Varlock encrypts; the desktop app uses the system's own password store.
 */
export interface AppHost {
  readonly desktop?: DesktopControls;
  readonly forgetAccount: () => Promise<void>;
  /** Nothing until storage has been connected once. */
  readonly load: () => Promise<Computer | undefined>;
  /** Changes whenever the settings do, including when another program changed them. */
  readonly stamp: () => Promise<string>;
  readonly openInBrowser: (url: string) => void;
  readonly recorder: {
    readonly connection: () => Promise<RecorderConnection | undefined>;
    readonly start: () => Promise<void>;
    readonly stop: () => Promise<void>;
  };
  readonly saveAccount: (account: { readonly credential: string; readonly deviceId: string }) => Promise<void>;
  readonly saveAgentInstructions: (setting: AgentInstructionsSetting) => Promise<void>;
  readonly saveRecordingRules: (rules: { readonly capturePolicyId: string; readonly policyVersion: string }) => Promise<void>;
  readonly saveStorage: (details: StorageDetails) => Promise<void>;
}
