import { bytesToBase64Url, constantTimeEqual, sha256Hex, signBytes } from "@traice/crypto";
import { canonicalBytes } from "@traice/privacy-pipeline";

import type { SignInStatus } from "./contract";
import {
  type ConnectionDependencies,
  createCredential,
  postJson,
  randomToken,
  send,
  text,
  traicerEndpoint,
} from "./device-connection";
import type { Identity } from "./host";

export const RETURN_PATH = "/signed-in";
const CLIENT_IDS = { browser: "traicer-cli", desktop: "traicer-desktop" } as const;
const DEFAULT_MINUTES = 10;

export type SignInPage = "earnings" | "storage";

interface Attempt {
  readonly computer: Identity;
  readonly credential: string;
  readonly expiresAt: number;
  readonly redirectUri: string;
  readonly requestId: string;
  readonly returnTo: SignInPage;
  readonly state: string;
  readonly verifier: string;
}

export class SignInProblem extends Error {
  constructor(message: string, readonly returnTo?: SignInPage) {
    super(message);
  }
}

const challengeFor = async (verifier: string): Promise<string> =>
  bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

/**
 * Signs in with a real browser and no code to copy.
 *
 * This computer first tells Traice what it is, proves it holds its own signing
 * key, and says where to send the answer: an address only this computer can be
 * reached at. The browser then brings back a code that works once, for a minute,
 * and only together with a secret that never left this process. So a link sent by
 * someone else can't connect anything: the code would arrive here, where nobody
 * asked for it, and their computer would never see it.
 */
export const createSignIn = (options: {
  readonly computerName: string;
  readonly dependencies?: ConnectionDependencies;
  readonly isDesktop: boolean;
  readonly onConnected: (account: { readonly credential: string; readonly deviceId: string }) => Promise<void>;
  readonly system: string;
  readonly version: string;
}) => {
  const dependencies = options.dependencies ?? {};
  const now = dependencies.now ?? Date.now;
  const clientId = CLIENT_IDS[options.isDesktop ? "desktop" : "browser"];
  let attempt: Attempt | undefined;
  let status: SignInStatus = { phase: "idle" };

  const fail = (message: string, returnTo?: SignInPage): never => {
    attempt = undefined;
    status = { message, phase: "failed" };
    throw new SignInProblem(message, returnTo);
  };

  return {
    cancel: (): void => {
      attempt = undefined;
      status = { phase: "idle" };
    },
    /** Handles the browser coming back. Every way this can go wrong ends the attempt or leaves it untouched. */
    finish: async (query: URLSearchParams): Promise<SignInPage> => {
      const current = attempt;
      const state = query.get("state") ?? "";
      // Not an answer to what this computer asked, so the real one can still arrive.
      if (!current || !constantTimeEqual(state, current.state)) {
        throw new SignInProblem("This link doesn't match a sign-in started on this computer.");
      }
      // One answer per attempt, whatever it says.
      attempt = undefined;
      const stop = (message: string) => fail(message, current.returnTo);
      if (now() >= current.expiresAt) return stop("That took too long. Start signing in again.");
      if (query.has("error")) return stop("You chose not to connect this computer.");
      const code = query.get("code");
      if (!code || code.length > 200) return stop("Traice sent back an answer Traicer can't use. Try again.");
      status = { phase: "finishing" };
      const { marketplace } = current.computer.settings;
      const proof = {
        client_id: clientId,
        code,
        code_verifier: current.verifier,
        redirect_uri: current.redirectUri,
        request_id: current.requestId,
      };
      const response = await send(dependencies)(postJson(
        traicerEndpoint(marketplace.apiBaseUrl, "/browser-authorizations/token"),
        {
          ...proof,
          credential: current.credential,
          grant_type: "authorization_code",
          signature: await signBytes(current.computer.secrets.signingPrivateKey, canonicalBytes(proof)),
        }
      )).catch(() => undefined);
      if (!response) return stop("Traicer couldn't reach Traice. Check your connection, then try again.");
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      const deviceId = text(body.device_id);
      if (!response.ok || !deviceId) return stop("Traice couldn't connect this computer. Start signing in again.");
      try {
        await options.onConnected({ credential: current.credential, deviceId });
      } catch {
        return stop("You're signed in, but Traicer couldn't finish setting up. Try again.");
      }
      status = { phase: "done" };
      return current.returnTo;
    },
    start: async (computer: Identity, origin: string, returnTo: SignInPage = "storage"): Promise<string> => {
      const { credential, prefix } = createCredential();
      const verifier = randomToken(48);
      const state = randomToken(32);
      const redirectUri = `${origin}${RETURN_PATH}`;
      const { device } = computer.settings;
      const request = {
        client_id: clientId,
        code_challenge: await challengeFor(verifier),
        code_challenge_method: "S256",
        credential: { token_hash: await sha256Hex(credential), token_prefix: prefix },
        device: {
          adapters: computer.settings.capture.adapters.map(({ provider }) => provider),
          client_version: options.version,
          name: options.computerName.slice(0, 80) || "My computer",
          operating_system_class: options.system,
          public_key: device.signingPublicKey,
        },
        redirect_uri: redirectUri,
        state,
      };
      const response = await send(dependencies)(postJson(
        traicerEndpoint(computer.settings.marketplace.apiBaseUrl, "/browser-authorizations"),
        { ...request, signature: await signBytes(computer.secrets.signingPrivateKey, canonicalBytes(request)) }
      )).catch(() => undefined);
      if (!response) return fail("Traicer couldn't reach Traice. Check your connection, then try again.");
      if (response.status === 429) return fail("Too many tries from this network. Wait a few minutes, then try again.");
      if (response.status === 404) return fail("Traice isn't ready for signing in this way yet. Run traicer setup in a terminal instead.");
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      const requestId = text(body.request_id);
      const url = text(body.authorization_url);
      if (!response.ok || !requestId || !url || !/^https?:\/\//.test(url)) {
        return fail("Traice couldn't start a sign-in. Try again in a minute.");
      }
      const expiresAt = now() + (Number(body.expires_in) || DEFAULT_MINUTES * 60) * 1000;
      attempt = { computer, credential, expiresAt, redirectUri, requestId, returnTo, state, verifier };
      status = { expiresAt, phase: "waiting" };
      return url;
    },
    status: (): SignInStatus => {
      if (status.phase === "waiting" && now() >= status.expiresAt) {
        attempt = undefined;
        status = { message: "That took too long. Start signing in again.", phase: "failed" };
      }
      return status;
    },
  };
};

export type SignIn = ReturnType<typeof createSignIn>;
