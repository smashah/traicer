import { beforeEach, describe, expect, test } from "bun:test";

import { sha256Hex, verifyBytes } from "@traice/crypto";
import { canonicalBytes } from "@traice/privacy-pipeline";

import type { Computer } from "../src";
import { createSignIn, type SignIn } from "../src/sign-in";
import { makeComputer, startBucket, startTestApp } from "./support";

const ORIGIN = "http://127.0.0.1:50000";
type Sent = Record<string, unknown> & { readonly credential: { readonly token_hash: string } & string };

let now: number;
let sent: { readonly body: Sent; readonly path: string }[];
let answer: () => Response;
let connected: { readonly credential: string; readonly deviceId: string }[];
let signIn: SignIn;
let computer: Computer;

beforeEach(async () => {
  now = 1_000_000;
  sent = [];
  connected = [];
  answer = () => Response.json({ device_id: "device-from-traice" });
  computer = await makeComputer("http://127.0.0.1:9");
  signIn = createSignIn({
    computerName: "Studio Mac",
    dependencies: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        sent.push({ body: await request.json() as Sent, path });
        return path.endsWith("/token")
          ? answer()
          : Response.json({ authorization_url: "https://app.traice.market/connect?request=r1", expires_in: 600, request_id: "r1" });
      },
      now: () => now,
    },
    isDesktop: false,
    onConnected: async (account) => { connected.push(account); },
    system: "macOS",
    version: "1.0.0",
  });
});

const back = (values: Record<string, string>) => signIn.finish(new URLSearchParams(values));
const state = (): string => String(sent[0]!.body.state);

describe("signing in without a code to copy", () => {
  test("proves it's this computer, and keeps the secrets here until they're needed", async () => {
    await signIn.start(computer, ORIGIN);
    const { signature, ...request } = sent[0]!.body;
    expect(request).toMatchObject({ code_challenge_method: "S256", redirect_uri: `${ORIGIN}/signed-in` });
    expect(await verifyBytes(computer.settings.device.signingPublicKey, String(signature), canonicalBytes(request))).toBe(true);
    await back({ code: "c1", state: state() });
    const token = sent[1]!.body;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(token.code_verifier)));
    expect(Buffer.from(digest).toString("base64url")).toBe(String(request.code_challenge));
    expect(JSON.stringify(request)).not.toContain(String(token.code_verifier));
    expect(await sha256Hex(token.credential)).toBe(sent[0]!.body.credential.token_hash);
    expect(JSON.stringify(request)).not.toContain(token.credential);
    expect(connected).toEqual([{ credential: token.credential, deviceId: "device-from-traice" }]);
    expect(signIn.status()).toEqual({ phase: "done" });
  });

  test("ignores a link that this computer didn't ask for", async () => {
    // Someone sends a link holding their own code before any sign-in was started.
    await expect(back({ code: "attacker", state: "attacker" })).rejects.toThrow("doesn't match");
    await signIn.start(computer, ORIGIN);
    // And again while the real one is open. The real one can still finish.
    for (const wrong of ["attacker", "", state().slice(1), `${state()}x`]) {
      await expect(back({ code: "attacker", state: wrong })).rejects.toThrow("doesn't match");
    }
    await expect(back({ code: "attacker" })).rejects.toThrow("doesn't match");
    expect(sent).toHaveLength(1);
    expect(signIn.status().phase).toBe("waiting");
    await back({ code: "c1", state: state() });
    expect(connected).toHaveLength(1);
  });

  test("an answer works once", async () => {
    await signIn.start(computer, ORIGIN);
    await Promise.allSettled([back({ code: "c1", state: state() }), back({ code: "c1", state: state() })]);
    await expect(back({ code: "c1", state: state() })).rejects.toThrow("doesn't match");
    expect(sent.filter(({ path }) => path.endsWith("/token"))).toHaveLength(1);
    expect(connected).toHaveLength(1);
  });

  test("an answer that comes too late is refused", async () => {
    await signIn.start(computer, ORIGIN);
    now += 600_000;
    await expect(back({ code: "c1", state: state() })).rejects.toThrow("too long");
    expect(sent).toHaveLength(1);
    expect(connected).toEqual([]);
  });

  test("starting again or stopping makes the earlier link useless", async () => {
    await signIn.start(computer, ORIGIN);
    const earlier = state();
    await signIn.start(computer, ORIGIN);
    await expect(back({ code: "c1", state: earlier })).rejects.toThrow("doesn't match");
    signIn.cancel();
    await expect(back({ code: "c1", state: String(sent[1]!.body.state) })).rejects.toThrow("doesn't match");
    expect(connected).toEqual([]);
  });

  test("saying no, or a refusal from Traice, connects nothing", async () => {
    await signIn.start(computer, ORIGIN);
    await expect(back({ error: "access_denied", state: state() })).rejects.toThrow("chose not to");
    sent = [];
    await signIn.start(computer, ORIGIN);
    answer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    await expect(back({ code: "c1", state: state() })).rejects.toThrow("couldn't connect");
    expect(connected).toEqual([]);
    expect(signIn.status().phase).toBe("failed");
  });

  test("won't open anything but a web address", async () => {
    signIn = createSignIn({
      computerName: "Mac",
      dependencies: { fetch: async () => Response.json({ authorization_url: "file:///etc/passwd", request_id: "r1" }) },
      isDesktop: false,
      onConnected: async () => undefined,
      system: "macOS",
      version: "1.0.0",
    });
    await expect(signIn.start(computer, ORIGIN)).rejects.toThrow("couldn't start");
  });
});

describe("the page the browser comes back to", () => {
  test("opens from Traice's site, shows nothing it was given, and can't be used by a script", async () => {
    const app = await startTestApp();
    const bucket = startBucket();
    try {
      const url = `${app.base()}/signed-in?state=<script>alert(1)</script>&code=secretcode`;
      const page = await fetch(url, { headers: { "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" } });
      const html = await page.text();
      expect(page.status).toBe(200);
      expect(html).toContain("isn&#39;t connected");
      expect(html).not.toContain("secretcode");
      expect(html).not.toContain("<script");
      expect((await fetch(url, { headers: { "sec-fetch-mode": "no-cors", "sec-fetch-site": "cross-site" } })).status).toBe(403);
      expect((await fetch(url, { headers: { origin: "https://evil.example", "sec-fetch-mode": "navigate" } })).status).toBe(403);
      expect((await app.ask("/sign-in", {})).body).toMatchObject({ code: "no_storage" });
    } finally {
      await app.end();
      await bucket.stop();
    }
  });
});
