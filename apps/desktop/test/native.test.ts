import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { generateDeviceSigningKeyPair } from "@traice/crypto";

import { connectNative, type Native, type NativeEvent } from "../sidecar/native";
import { recorderBootstrap } from "../sidecar/recorder";
import { createDesktopSettings } from "../sidecar/settings";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { force: true, recursive: true });
});

/** Stands in for the native part, with a password store that is only a Map. */
const fakeNative = (vault: Map<string, string>) => ({
  ask: (async (name: string, value?: unknown): Promise<unknown> => {
    if (name === "vault_read") return vault.get(String(value)) ?? null;
    if (name === "vault_write") {
      const { key, value: next } = value as { key: string; value: string | null };
      if (next === null) vault.delete(key);
      else vault.set(key, next);
    }
    return null;
  }) as Native["ask"],
});
const storage = { accessKeyId: "id", bucket: "sessions", endpoint: "https://storage.example", region: "auto", secretAccessKey: "secret" };

describe("talking to the native part", () => {
  test("matches each answer to its question, however they arrive", async () => {
    const written: string[] = [];
    let feed: (text: string) => void = () => undefined;
    let end: () => void = () => undefined;
    const events: NativeEvent[] = [];
    const input = new ReadableStream<Uint8Array>({
      start: (controller) => {
        feed = (text) => controller.enqueue(new TextEncoder().encode(text));
        end = () => controller.close();
      },
    });
    const native = connectNative({ input, onEvent: (event) => events.push(event), write: (line) => written.push(line) });
    const first = native.ask("vault_read", "settings-v2");
    const second = native.ask("opens_at_login");
    expect(written.map((line) => JSON.parse(line))).toEqual([
      { id: 1, method: "vault_read", value: "settings-v2" }, { id: 2, method: "opens_at_login" },
    ]);
    feed('not json\n{"id":2,"result":true}\n{"id":1,"res');
    expect(await second).toBe(true);
    feed('ult":"é"}\n{"event":"pause"}\n{"event":"something-else"}\n');
    expect(await first).toBe("é");
    const third = native.ask("certificates");
    feed('{"id":3,"error":"No"}\n');
    await expect(third).rejects.toThrow("No");
    // When the native part goes, nothing is left waiting and Traicer closes.
    const fourth = native.ask("certificates");
    end();
    await expect(fourth).rejects.toThrow("closing");
    expect(events).toEqual(["pause", "quit"]);
  });
});

describe("settings in the system's password store", () => {
  test("starts with nothing, then keeps one identity for good", async () => {
    const vault = new Map<string, string>();
    const settings = createDesktopSettings(fakeNative(vault));
    expect(await settings.load()).toBeUndefined();
    await settings.saveStorage(storage);
    const first = (await settings.load())!;
    expect(first.secrets.storage).toEqual({ accessKeyId: "id", secretAccessKey: "secret" });
    const before = settings.stamp();
    await settings.saveStorage({ ...storage, bucket: "another", secretAccessKey: "changed" });
    const second = (await createDesktopSettings(fakeNative(vault)).load())!;
    expect(settings.stamp()).not.toBe(before);
    expect(second.settings.storage.bucket).toBe("another");
    expect(second.secrets.storage?.secretAccessKey).toBe("changed");
    // A new key here would make every saved trace unreadable.
    expect(second.secrets.vaultKey).toBe(first.secrets.vaultKey);
    expect(second.settings.device).toEqual(first.settings.device);
    // The settings hold no secret that opens a trace, a bucket or an account.
    const kept = vault.get("settings-v2")!;
    for (const secret of [first.secrets.vaultKey, first.secrets.signingPrivateKey, "changed"]) expect(kept).not.toContain(secret);
  });

  test("carries on with what version 0.7 kept", async () => {
    const keys = await generateDeviceSigningKeyPair();
    const old = {
      adapterCapability: "old-capability-0123456789", bucket: "old-bucket", bucketAlias: "seller-abc", capturePolicyId: "p1",
      client: "codex", deviceId: "d1", endpoint: "https://old.example", marketplaceApi: "https://api.traice.market",
      marketplaceConnected: true, policyAllowedPaths: ["/v1/responses"], policyVersion: "policy/2", prefix: "traice",
      provider: "openai", publicKey: keys.publicKey, redactionProfile: "strict-default", region: "auto", signerKeyId: keys.keyId,
      storageAccessKeyId: "old-id",
    };
    const vault = new Map([
      ["capture-config-v1", JSON.stringify(old)], ["device-signing-private-key", keys.privateKey], ["marketplace-credential", "trc_1"],
      ["storage-secret-access-key", "old-secret"], ["trace-wrapping-key", "wrapping"],
    ]);
    const settings = createDesktopSettings(fakeNative(vault));
    const first = (await settings.load())!;
    expect(vault.has("settings-v2")).toBe(false);
    expect(first.secrets).toEqual({
      marketplaceCredential: "trc_1", signingPrivateKey: keys.privateKey,
      storage: { accessKeyId: "old-id", secretAccessKey: "old-secret" }, vaultKey: "wrapping",
    });
    expect(first.settings).toMatchObject({
      device: { id: "d1", signerKeyId: keys.keyId },
      marketplace: { recordingRules: { capturePolicyId: "p1", policyVersion: "policy/2" } },
      storage: { bucket: "old-bucket", prefix: "traice" },
    });
    expect(first.settings.capture.adapters.map(({ provider }) => provider)).toEqual(["openai"]);

    await settings.saveSettings((current) => ({ ...current, privacy: { agentInstructions: "never" } }));
    const second = (await createDesktopSettings(fakeNative(vault)).load())!;
    expect(second.secrets).toEqual(first.secrets);
    expect(second.settings.privacy?.agentInstructions).toBe("never");
    // The old record is left as it was, so going back to 0.7 still works.
    expect(vault.get("capture-config-v1")).toBe(JSON.stringify(old));

    await settings.saveAccount({ credential: "trc_2", deviceId: "d2" });
    const third = (await settings.load())!;
    expect(third.settings.capture.adapters).toHaveLength(2);
    expect(third.settings.marketplace.recordingRules).toBeUndefined();
    await settings.forgetAccount();
    expect((await settings.load())!.secrets.marketplaceCredential).toBeUndefined();
  });

  test("gives the recorder settings it accepts", async () => {
    const { Schema } = await import("effect");
    const { Bootstrap } = await import("@traice/api-contract");
    const settings = createDesktopSettings(fakeNative(new Map()));
    await settings.saveStorage(storage);
    const bootstrap = recorderBootstrap((await settings.load())!, "c".repeat(43), { certificatePem: "cert", privateKeyPem: "key" });
    expect(Schema.decodeUnknownSync(Bootstrap)(JSON.parse(JSON.stringify(bootstrap)))).toBeTruthy();
  });
});

describe("the program itself", () => {
  test("shows the same app, asks only the native part for secrets, and closes with it", async () => {
    const folder = await mkdtemp(join(tmpdir(), "traicer-desktop-"));
    folders.push(folder);
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../sidecar/index.ts"), "app", folder, "9.9.9"], {
      env: { HOME: folder, PATH: process.env.PATH ?? "" },
      stderr: "inherit",
      stdin: "pipe",
      stdout: "pipe",
    });
    const vault = new Map<string, string>();
    const native = fakeNative(vault);
    let ready: (url: string) => void = () => undefined;
    const url = new Promise<string>((settle) => { ready = settle; });
    void (async () => {
      let text = "";
      for await (const chunk of child.stdout) {
        text += new TextDecoder().decode(chunk);
        for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
          const message = JSON.parse(text.slice(0, end)) as { event?: string; id: number; method: string; url: string; value: unknown };
          text = text.slice(end + 1);
          if (message.event === "ready") ready(message.url);
          else child.stdin.write(`${JSON.stringify({ id: message.id, result: await (native.ask as (name: string, value: unknown) => Promise<unknown>)(message.method, message.value) })}\n`);
        }
      }
    })();
    const [base, ticket] = (await url).split("/#ticket=");
    expect(await (await fetch(`${base}/`)).text()).toContain("<title>Traicer</title>");
    const { session } = await (await fetch(`${base}/api/session`, { body: JSON.stringify({ ticket }), method: "POST" })).json() as { session: string };
    const overview = await (await fetch(`${base}/api/overview`, { headers: { "x-traicer-session": session } })).json();
    expect(overview).toMatchObject({ isDesktop: true, recorder: { state: "off" }, storage: { isConnected: false }, version: "9.9.9" });
    await child.stdin.end();
    expect(await child.exited).toBe(0);
  }, 30_000);
});
