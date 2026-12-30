import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { generateDeviceSigningKeyPair, sha256Hex, verifyBytes } from "@traice/crypto";
import { canonicalBytes } from "@traice/privacy-pipeline";

import { createBootstrap, updateTraicerConfig, type TraicerConfig } from "../src/config";
import {
  agreeRecordingRules,
  readSetupProgress,
  recordedEndpoints,
  requestDevice,
  waitForApproval,
} from "@traice/local-app/device-connection";
import { hasLocalSecret, saveLocalSecrets } from "../src/local-secrets";
import { createScaffold } from "../src/scaffold";
import { formatSetupProgress } from "../src/setup";
import { openSetupPage, type SetupPage } from "../src/setup-page";
import { parseStorageDetails, StorageProblem } from "@traice/local-app/storage-details";

const keys = await generateDeviceSigningKeyPair();
const encryptSecret = async (value: string) => `varlock("${Buffer.from(value).toString("base64")}")`;

const scaffold = async () => {
  const directory = await mkdtemp(join(tmpdir(), "traicer-setup-"));
  const { config } = await createScaffold({
    bucket: "sessions",
    directory,
    endpoint: "https://s3.example.com",
    marketplaceApiBaseUrl: "https://api.example.test",
    region: "eu-west-2",
    storage: "existing-s3",
  }, { encryptSecret, generateSigningKeyPair: async () => keys });
  return { config, directory };
};

const computer = { name: "Test Mac", system: "macOS", version: "0.7.0" };

describe("storage details", () => {
  const key = { accessKeyId: "id", bucket: "my-sessions", secretAccessKey: "secret" };

  test("turns a Cloudflare account ID or address into the same endpoint", () => {
    const id = "a".repeat(32);
    for (const account of [id, `https://${id}.r2.cloudflarestorage.com/my-sessions`]) {
      expect(parseStorageDetails({ ...key, account, kind: "cloudflare-r2" })).toMatchObject({
        endpoint: `https://${id}.r2.cloudflarestorage.com`,
        region: "auto",
      });
    }
  });

  test("works out the Amazon address from the region", () => {
    expect(parseStorageDetails({ ...key, kind: "aws-s3", region: "eu-west-2" }).endpoint)
      .toBe("https://s3.eu-west-2.amazonaws.com");
  });

  test.each([
    [{ ...key, account: "nope", kind: "cloudflare-r2" }, "account ID"],
    [{ ...key, endpoint: "http://s3.example.com", kind: "other" }, "https://"],
    [{ ...key, endpoint: "https://a:b@s3.example.com", kind: "other" }, "password"],
    [{ ...key, bucket: "Bad Name", kind: "aws-s3" }, "bucket name"],
    [{ ...key, kind: "aws-s3", region: "eu.evil.test/" }, "region"],
    [{ ...key, kind: "aws-s3", secretAccessKey: " " }, "both parts"],
    [key, "Choose"],
  ])("explains what to fix in %o", (values, message) => {
    expect(() => parseStorageDetails(values)).toThrow(StorageProblem);
    expect(() => parseStorageDetails(values)).toThrow(message);
  });
});

describe("saved keys", () => {
  test("reach the disk encrypted, once, readable only by the owner", async () => {
    const { directory } = await scaffold();
    expect(await hasLocalSecret(directory, "TRAICER_STORAGE_SECRET_ACCESS_KEY")).toBeFalse();
    await saveLocalSecrets(directory, { TRAICER_STORAGE_SECRET_ACCESS_KEY: "first-$&-secret" }, encryptSecret);
    await saveLocalSecrets(directory, { TRAICER_STORAGE_SECRET_ACCESS_KEY: "second-secret" }, encryptSecret);
    const path = join(directory, ".env.local");
    const content = await readFile(path, "utf8");
    expect(content).not.toContain("secret\"");
    expect(content).not.toContain("second-secret");
    expect(content.match(/^TRAICER_STORAGE_SECRET_ACCESS_KEY=/gmu)).toHaveLength(1);
    expect(content).toMatch(/^TRAICER_CONTROL_TOKEN=varlock\(/mu);
    expect(await hasLocalSecret(directory, "TRAICER_STORAGE_SECRET_ACCESS_KEY")).toBeTrue();
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe("the storage page", () => {
  let page: SetupPage | undefined;
  afterEach(async () => {
    await page?.stop();
    page = undefined;
  });
  const open = (needsStorage = true) => {
    page = openSetupPage({
      check: async ({ secretAccessKey }) => {
        if (secretAccessKey === "wrong-secret") throw new StorageProblem("That key doesn't work");
      },
      defaults: { bucket: "\"><script>alert(1)</script>" },
      needsStorage,
    });
    return page;
  };
  const submit = (url: string, secretAccessKey: string, origin = new URL(url).origin) => fetch(url, {
    body: new URLSearchParams({
      accessKeyId: "id", bucket: "my-sessions", endpoint: "https://s3.example.com", kind: "other", secretAccessKey,
    }),
    headers: { origin },
    method: "POST",
    redirect: "manual",
  });

  test("answers only at its secret address, under its own name", async () => {
    const { url } = open();
    const { origin, port } = new URL(url);
    expect((await fetch(origin)).status).toBe(404);
    expect((await fetch(url, { headers: { host: `evil.test:${port}` } })).status).toBe(403);
    expect((await submit(url, "good", "https://evil.test")).status).toBe(403);
    const response = await fetch(url);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("<script>alert");
  });

  test("keeps asking after a bad key, and never shows the secret again", async () => {
    const { storage, url } = open();
    const refused = await submit(url, "wrong-secret");
    const body = await refused.text();
    expect(refused.status).toBe(422);
    expect(body).toContain("That key doesn&#39;t work");
    expect(body).not.toContain("wrong-secret");
    expect((await submit(url, "good-secret")).status).toBe(303);
    expect((await storage(1000)).secretAccessKey).toBe("good-secret");
  });

  test("moves on to the code, then to the end", async () => {
    const { finish, showConnection, url } = open(false);
    expect(await (await fetch(`${url}/stage`)).text()).toBe("preparing");
    showConnection({ fingerprint: "abc123", userCode: "ABCD-EFGH", verificationUrl: "https://app.example.test/device?user_code=ABCD-EFGH" });
    const connect = await (await fetch(url)).text();
    expect(connect).toContain("ABCD-EFGH");
    expect(connect).toContain("abc123");
    finish("https://app.example.test/seller/onboarding");
    expect(await (await fetch(url)).text()).toContain("https://app.example.test/seller/onboarding");
  });

  test("gives up when nobody answers", async () => {
    expect(open().storage(5)).rejects.toThrow("in time");
  });
});

describe("connecting a computer", () => {
  const reply = (body: unknown, status = 200) => Response.json(body, { status });

  test("sends only the hash of the access key until the person approves", async () => {
    const { config } = await scaffold();
    const sent: Request[] = [];
    const answers = [
      reply({ device_code: "d".repeat(40), expires_in: 600, interval: 5, user_code: "ABCD-EFGH", verification_uri_complete: "https://app.example.test/device?user_code=ABCD-EFGH" }),
      reply({ error: "authorization_pending" }, 400),
      reply({ error: "slow_down" }, 400),
      reply({ device_id: "server-device" }),
    ];
    const waits: number[] = [];
    const dependencies = {
      fetch: async (request: Request) => {
        sent.push(request);
        return answers.shift()!;
      },
      sleep: async (milliseconds: number) => {
        waits.push(milliseconds);
      },
    };
    const request = await requestDevice(config, computer, dependencies);
    const first = await sent[0]!.text();
    expect(request.credential).toMatch(/^trc_[\w-]{8}_[\w-]{43}$/u);
    expect(first).not.toContain(request.credential);
    expect(JSON.parse(first).credential.token_hash).toBe(await sha256Hex(request.credential));
    expect(await waitForApproval(config, request, dependencies)).toBe("server-device");
    expect(waits).toEqual([5250, 5250, 10_250]);
  });

  test.each([
    ["access_denied", "declined"],
    ["expired_token", "ran out"],
    ["invalid_grant", "new code"],
  ])("explains %s", async (error, message) => {
    const { config } = await scaffold();
    expect(waitForApproval(config, {
      credential: "c", deviceCode: "d", expiresAt: Date.now() + 60_000, intervalMs: 1, userCode: "u", verificationUrl: "https://app.example.test",
    }, { fetch: async () => reply({ error }, 400), sleep: async () => undefined })).rejects.toThrow(message);
  });

  test("won't send an access key over plain http", async () => {
    const { config } = await scaffold();
    expect(requestDevice({ ...config, marketplace: { apiBaseUrl: "http://api.example.test" } }, computer))
      .rejects.toThrow("https://");
  });
});

describe("recording rules", () => {
  const secrets = { credential: "trc_test", signingPrivateKey: keys.privateKey };
  const active = (config: TraicerConfig, endpointAllowlist = recordedEndpoints(config)) => ({
    data: { endpointAllowlist, id: "rules-1", policyVersion: 4, redactionProfile: "strict-default", status: "active" },
    success: true,
  });

  test("reuses matching rules, so other computers on the account keep working", async () => {
    const { config } = await scaffold();
    const methods: string[] = [];
    expect(await agreeRecordingRules(config, secrets, {
      fetch: async (request) => {
        methods.push(request.method);
        return Response.json(active(config));
      },
    })).toEqual({ capturePolicyId: "rules-1", policyVersion: "policy/4" });
    expect(methods).toEqual(["GET"]);
  });

  test("signs new rules that name every address it records from", async () => {
    const { config } = await scaffold();
    let committed: Record<string, unknown> = {};
    const result = await agreeRecordingRules(config, secrets, {
      fetch: async (request) => {
        if (request.method === "GET") return Response.json(active(config, ["https://api.anthropic.com/v1/messages"]));
        committed = await request.json() as Record<string, unknown>;
        return Response.json({ data: { id: "rules-2", policyVersion: 5 }, success: true });
      },
    });
    expect(result).toEqual({ capturePolicyId: "rules-2", policyVersion: "policy/5" });
    const { signature, ...rules } = committed;
    expect(rules.endpointAllowlist).toEqual([
      "https://api.anthropic.com/v1/messages",
      "https://api.openai.com/v1/chat/completions",
      "https://api.openai.com/v1/responses",
      "https://chatgpt.com/backend-api/codex/responses",
    ]);
    expect(await verifyBytes(keys.publicKey, signature as string, canonicalBytes(rules))).toBeTrue();
  });

  test("the background service uses the agreed rules, and a nickname Traice accepts", async () => {
    const { directory } = await scaffold();
    const config = await updateTraicerConfig(directory, (current) => ({
      ...current,
      marketplace: { ...current.marketplace, recordingRules: { capturePolicyId: "rules-2", policyVersion: "policy/5" } },
      storage: { ...current.storage, bucketAlias: "aws-s3" },
    }));
    const names = [
      "TRAICER_CONTROL_TOKEN", "TRAICER_SIGNING_PRIVATE_KEY", "TRAICER_STORAGE_ACCESS_KEY_ID",
      "TRAICER_STORAGE_SECRET_ACCESS_KEY", "TRAICER_VAULT_KEY",
    ];
    const before = names.map((name) => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = "x".repeat(43);
    try {
      const { capture } = createBootstrap(config);
      expect(capture?.policy).toMatchObject({ capturePolicyId: "rules-2", policyVersion: "policy/5" });
      expect(capture?.bucketAlias).toBe("seller-aws-s3");
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("the result", () => {
  const steps = { capture: true, credential: true, device: true, dryRun: true, profile: false, storage: true };

  test("comes from Traice, and names the one thing left", async () => {
    const progress = await readSetupProgress("https://api.example.test", "trc_test", {
      fetch: async () => Response.json({ data: { nextUrl: "https://app.example.test/profile", organisation: "Sam Studio", steps }, success: true }),
    });
    const text = formatSetupProgress(progress!);
    expect(text).toContain("not yet  Profile for buyers");
    expect(text).toContain("https://app.example.test/profile");
    expect(text).toContain("traicer run -- claude");
  });

  test("doesn't claim to be ready when a step is missing", () => {
    const text = formatSetupProgress({ organisation: "Sam Studio", steps: { ...steps, dryRun: false } });
    expect(text).toContain("isn't finished");
    expect(text).not.toContain("traicer run -- claude");
  });

  test("is unknown when Traice doesn't answer", async () => {
    expect(await readSetupProgress("https://api.example.test", "trc_test", {
      fetch: async () => new Response("no", { status: 401 }),
    })).toBeUndefined();
  });
});
