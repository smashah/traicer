import { bytesToBase64Url, sha256Hex, signBytes } from "@traice/crypto";
import { createMarketplaceClient, type MarketplaceFetch } from "@traice/marketplace-client";
import { canonicalBytes } from "@traice/privacy-pipeline";

import type { ComputerSettings } from "./host";

const CLIENT_ID = "traicer-cli";
const REDACTION_PROFILE = "strict-default";
const CHATGPT_CODEX = "https://chatgpt.com/backend-api/codex/responses";

/** The part of the settings needed to talk to Traice about this computer. */
export type ConnectionSettings = Pick<ComputerSettings, "capture" | "device" | "marketplace">;

export interface DeviceRequest {
  readonly credential: string;
  readonly deviceCode: string;
  readonly expiresAt: number;
  readonly intervalMs: number;
  readonly userCode: string;
  readonly verificationUrl: string;
}

export interface ConnectionDependencies {
  readonly fetch?: MarketplaceFetch;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export const send = (dependencies: ConnectionDependencies): MarketplaceFetch =>
  dependencies.fetch ?? ((request) => globalThis.fetch(request));

export const traicerEndpoint = (apiBaseUrl: string, path: string): URL => {
  const base = new URL(apiBaseUrl);
  if (base.protocol !== "https:" && base.hostname !== "127.0.0.1" && base.hostname !== "localhost") {
    throw new Error("The Traice address must start with https://");
  }
  return new URL(`/api/v1/traicer${path}`, base);
};

export const postJson = (url: URL, body: unknown): Request => new Request(url, {
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
  method: "POST",
});

export const randomToken = (bytes: number): string =>
  bytesToBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));

export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** The access key is made on this computer. Traice only ever stores its hash. */
export const createCredential = (): { readonly credential: string; readonly prefix: string } => {
  const prefix = randomToken(6);
  return { credential: `trc_${prefix}_${randomToken(32)}`, prefix };
};

/**
 * Asks Traice for a code the person approves in their browser. The access key is
 * made here, and only its hash is sent until they do.
 */
export const requestDevice = async (
  config: ConnectionSettings,
  computer: { readonly name: string; readonly system: string; readonly version: string },
  dependencies: ConnectionDependencies = {}
): Promise<DeviceRequest> => {
  const { credential, prefix } = createCredential();
  const response = await send(dependencies)(postJson(
    traicerEndpoint(config.marketplace.apiBaseUrl, "/device-authorizations"),
    {
      client_id: CLIENT_ID,
      credential: { token_hash: await sha256Hex(credential), token_prefix: prefix },
      device: {
        adapters: config.capture.adapters.map(({ provider }) => provider),
        client_version: computer.version,
        name: computer.name,
        operating_system_class: computer.system,
        public_key: config.device.signingPublicKey,
      },
    }
  )).catch(() => undefined);
  if (!response) throw new Error("Traicer couldn't reach Traice. Check your connection, then run this again.");
  if (response.status === 429) {
    throw new Error("Too many connection requests from this network. Wait a few minutes, then run this again.");
  }
  if (!response.ok) throw new Error(`Traice refused the connection request (HTTP ${response.status})`);
  const body = await response.json() as Record<string, unknown>;
  const deviceCode = text(body.device_code);
  const userCode = text(body.user_code);
  const verificationUrl = text(body.verification_uri_complete);
  if (!deviceCode || !userCode || !verificationUrl) throw new Error("Traice returned an invalid connection request");
  const now = dependencies.now ?? Date.now;
  return {
    credential,
    deviceCode,
    expiresAt: now() + (Number(body.expires_in) || 600) * 1000,
    intervalMs: (Number(body.interval) || 5) * 1000,
    userCode,
    verificationUrl,
  };
};

/** Waits for the person to approve. Returns the ID Traice gave this computer. */
export const waitForApproval = async (
  config: ConnectionSettings,
  request: DeviceRequest,
  dependencies: ConnectionDependencies = {}
): Promise<string> => {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  let intervalMs = request.intervalMs;
  while (now() < request.expiresAt) {
    // Asking exactly on the interval can land a moment early and be told to slow down.
    await sleep(intervalMs + 250);
    const response = await send(dependencies)(postJson(
      traicerEndpoint(config.marketplace.apiBaseUrl, "/device-authorizations/token"),
      {
        client_id: CLIENT_ID,
        credential: request.credential,
        device_code: request.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }
    )).catch(() => undefined);
    if (!response || response.status >= 500) continue;
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (response.ok) {
      const deviceId = text(body.device_id);
      if (!deviceId) throw new Error("Traice returned an invalid approval");
      return deviceId;
    }
    if (body.error === "slow_down") intervalMs += 5000;
    else if (body.error === "access_denied") throw new Error("You declined the connection. Run this again if that was a mistake.");
    else if (body.error === "expired_token") break;
    else if (body.error !== "authorization_pending") throw new Error("Traice couldn't finish the connection. Run this again for a new code.");
  }
  throw new Error("The code ran out before anyone approved it. Run this again for a new one.");
};

/** Every address Traicer records from. Codex on a ChatGPT login uses its own. */
export const recordedEndpoints = (config: ConnectionSettings): string[] => {
  const endpoints = config.capture.adapters.flatMap(({ allowedPaths, upstreamOrigin }) =>
    allowedPaths.map((path) => `${upstreamOrigin}${path}`)
  );
  return config.capture.adapters.some(({ provider }) => provider === "openai")
    ? [...endpoints, CHATGPT_CODEX]
    : endpoints;
};

/**
 * Sends the recording rules, signed by this computer. An account has one active
 * set, and replacing it stops its other computers, so matching rules are reused.
 */
export const agreeRecordingRules = async (
  config: ConnectionSettings,
  secrets: { readonly credential: string; readonly signingPrivateKey: string },
  dependencies: ConnectionDependencies = {}
): Promise<{ readonly capturePolicyId: string; readonly policyVersion: string }> => {
  const client = createMarketplaceClient({
    apiBaseUrl: config.marketplace.apiBaseUrl,
    credential: secrets.credential,
    fetch: send(dependencies),
  });
  const endpoints = recordedEndpoints(config);
  const current = await client.currentCapturePolicy().catch(() => undefined);
  if (
    current?.data.redactionProfile === REDACTION_PROFILE
    && endpoints.every((url) => current.data.endpointAllowlist.includes(url))
  ) {
    return { capturePolicyId: current.data.id, policyVersion: `policy/${current.data.policyVersion}` };
  }
  const rules = {
    deviceId: config.device.id,
    eligibilityRules: { unsupportedEndpoints: "deny", unsupportedRepositories: "deny" },
    endpointAllowlist: endpoints,
    redactionProfile: REDACTION_PROFILE,
    repositoryRules: { declaration: "deny by default; capture only explicitly configured clients" },
    signatureAlgorithm: "Ed25519" as const,
    status: "active" as const,
  };
  const { data } = await client.commitCapturePolicy({
    ...rules,
    signature: await signBytes(secrets.signingPrivateKey, canonicalBytes(rules)),
  });
  return { capturePolicyId: data.id, policyVersion: `policy/${data.policyVersion}` };
};

export const SETUP_STEPS = ["credential", "device", "storage", "capture", "dryRun", "profile"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export interface SetupProgress {
  readonly nextUrl?: string;
  readonly organisation: string;
  readonly steps: Readonly<Record<SetupStep, boolean>>;
}

/** What Traice itself says is done, so "finished" never rests on this computer's word. */
export const readSetupProgress = async (
  apiBaseUrl: string,
  credential: string,
  dependencies: ConnectionDependencies = {}
): Promise<SetupProgress | undefined> => {
  const response = await send(dependencies)(new Request(traicerEndpoint(apiBaseUrl, "/setup"), {
    headers: { authorization: `Bearer ${credential}` },
  })).catch(() => undefined);
  if (!response?.ok) return undefined;
  const body = await response.json().catch(() => ({})) as { readonly data?: Record<string, unknown> };
  const steps = body.data?.steps as Record<string, unknown> | undefined;
  if (!steps) return undefined;
  const nextUrl = text(body.data?.nextUrl);
  return {
    ...(nextUrl ? { nextUrl } : {}),
    organisation: text(body.data?.organisation) ?? "your account",
    steps: Object.fromEntries(SETUP_STEPS.map((step) => [step, steps[step] === true])) as Record<SetupStep, boolean>,
  };
};
