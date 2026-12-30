import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bytesToBase64Url, generateDeviceSigningKeyPair } from "@traice/crypto";
import type { MarketplaceFetch } from "@traice/marketplace-client";

import { type AppHost, type Computer, startLocalApp } from "../src";
import { type AppOverview, SESSION_HEADER } from "../src/contract";

export const BUCKET_KEY = "test-access-key";

/** Undoes the chunks and trailing checksum the S3 client wraps an upload in. */
const unwrap = (body: Uint8Array): Uint8Array => {
  const text = new TextDecoder("latin1").decode(body);
  const pieces: Uint8Array[] = [];
  let position = 0;
  while (position < body.length) {
    const end = text.indexOf("\r\n", position);
    const size = Number.parseInt(text.slice(position, end).split(";")[0]!, 16);
    if (!size) break;
    pieces.push(body.slice(end + 2, end + 2 + size));
    position = end + 2 + size + 2;
  }
  return new Uint8Array(Buffer.concat(pieces));
};

/** Just enough of an S3 bucket, in memory. */
export const startBucket = () => {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly headers: Headers }>();
  let isBroken = false;
  const server = Bun.serve({
    fetch: async (request) => {
      if (isBroken) return new Response(null, { status: 503 });
      if (!(request.headers.get("authorization") ?? "").includes(BUCKET_KEY)) return new Response(null, { status: 403 });
      const url = new URL(request.url);
      if (url.searchParams.has("versioning")) return new Response("<VersioningConfiguration/>");
      const found = objects.get(url.pathname);
      if (request.method === "PUT") {
        const raw = new Uint8Array(await request.arrayBuffer());
        const isWrapped = request.headers.has("x-amz-decoded-content-length");
        const kept = new Headers();
        for (const [name, value] of request.headers) if (name.startsWith("x-amz-meta-")) kept.set(name, value);
        objects.set(url.pathname, { bytes: isWrapped ? unwrap(raw) : raw, headers: kept });
        return new Response(null, { headers: { etag: '"1"' } });
      }
      if (request.method === "DELETE") {
        objects.delete(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (!found) return new Response(null, { status: 404 });
      const headers = new Headers(found.headers);
      headers.set("content-length", String(found.bytes.length));
      headers.set("etag", '"1"');
      return new Response(request.method === "HEAD" ? null : found.bytes.slice(), { headers });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return {
    break: (value: boolean) => { isBroken = value; },
    endpoint: `http://127.0.0.1:${server.port}`,
    /** The saved traces, without the small object the storage check writes. */
    objects,
    stop: () => server.stop(true),
  };
};

export const makeComputer = async (endpoint: string): Promise<Computer> => {
  const keys = await generateDeviceSigningKeyPair();
  return {
    secrets: {
      signingPrivateKey: keys.privateKey,
      vaultKey: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    },
    settings: {
      capture: { adapters: [{ allowedPaths: ["/v1/messages"], provider: "anthropic", upstreamOrigin: "https://api.anthropic.com" }] },
      device: { id: crypto.randomUUID(), signerKeyId: keys.keyId, signingPublicKey: keys.publicKey },
      marketplace: { apiBaseUrl: "http://127.0.0.1:9" },
      storage: {
        addressingStyle: "path",
        bucket: "sessions",
        bucketAlias: "seller-storage",
        endpoint,
        prefix: "traices/",
        provider: "other",
        signingRegion: "us-east-1",
      },
    },
  };
};

/** An app with invented history, its own folder and a host that keeps everything in memory. */
export const startTestApp = async (options: { readonly marketplaceFetch?: MarketplaceFetch } = {}) => {
  const folder = await mkdtemp(join(tmpdir(), "traicer-app-"));
  const home = join(folder, "home");
  const directory = join(folder, "settings");
  await mkdir(home, { recursive: true });
  await mkdir(directory, { recursive: true });
  let computer: Computer | undefined;
  let version = 0;
  const opened: string[] = [];
  const change = (next: Computer): void => {
    computer = next;
    version += 1;
  };
  const current = (): Computer => {
    if (!computer) throw new Error("Nothing is set up");
    return computer;
  };
  const host: AppHost = {
    forgetAccount: async () => {
      const { marketplaceCredential: _credential, ...secrets } = current().secrets;
      change({ ...current(), secrets });
    },
    load: async () => computer,
    openInBrowser: (url) => { opened.push(url); },
    recorder: { connection: async () => undefined, start: async () => undefined, stop: async () => undefined },
    saveAccount: async ({ credential, deviceId }) => change({
      secrets: { ...current().secrets, marketplaceCredential: credential },
      settings: { ...current().settings, device: { ...current().settings.device, id: deviceId } },
    }),
    saveAgentInstructions: async (agentInstructions) =>
      change({ ...current(), settings: { ...current().settings, privacy: { agentInstructions } } }),
    saveRecordingRules: async (recordingRules) => change({
      ...current(),
      settings: { ...current().settings, marketplace: { ...current().settings.marketplace, recordingRules } },
    }),
    saveStorage: async (details) => {
      const made = await makeComputer(details.endpoint);
      change({ ...made, secrets: { ...made.secrets, storage: { accessKeyId: details.accessKeyId, secretAccessKey: details.secretAccessKey } } });
    },
    stamp: async () => String(version),
  };
  const start = () => startLocalApp({
    assets: { "/": { body: "<!doctype html><title>Traicer</title>", type: "text/html; charset=utf-8" } },
    directory,
    host,
    ...(options.marketplaceFetch ? { marketplaceFetch: options.marketplaceFetch } : {}),
    place: { environment: {}, home, system: "darwin" },
    version: "0.0.0-test",
  });
  let app = start();
  let session = "";
  const base = () => `http://127.0.0.1:${app.port}`;
  const enter = async (): Promise<void> => {
    const ticket = app.windowUrl().split("ticket=")[1];
    const response = await fetch(`${base()}/api/session`, { body: JSON.stringify({ ticket }), method: "POST" });
    session = (await response.json() as { session: string }).session;
  };
  await enter();
  const ask = async <T = Record<string, unknown>>(path: string, body?: unknown): Promise<{ readonly body: T; readonly status: number }> => {
    const response = await fetch(`${base()}/api${path}`, {
      headers: { [SESSION_HEADER]: session },
      ...(body === undefined ? {} : { body: JSON.stringify(body), method: "POST" }),
    });
    return { body: await response.json() as T, status: response.status };
  };
  return {
    app: () => app,
    ask,
    base,
    computer: current,
    directory,
    end: async (): Promise<void> => {
      await app.close();
      await rm(folder, { force: true, recursive: true });
    },
    home,
    opened,
    restart: async (): Promise<void> => {
      await app.close();
      app = start();
      await enter();
    },
    session: () => session,
    /** Waits until the overview says so. */
    until: async (isReady: (overview: AppOverview) => boolean): Promise<AppOverview> => {
      for (let tries = 0; tries < 400; tries += 1) {
        const { body } = await ask<AppOverview>("/overview");
        if (isReady(body)) return body;
        await Bun.sleep(25);
      }
      throw new Error("The app never got there");
    },
  };
};
