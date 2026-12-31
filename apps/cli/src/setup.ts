import { hostname } from "node:os";

import { discoverWranglerIdentity, findWranglerExecutables } from "@traice/local-app/cloudflare";
import { updateTraicerConfig, type TraicerConfig } from "./config";
import {
  requestDevice,
  waitForApproval,
  type SetupProgress,
} from "@traice/local-app/device-connection";
import { hasLocalSecret, saveLocalSecrets } from "./local-secrets";
import { createScaffold, encryptWithVarlock, promoteIdentity, readExistingScaffold, readIdentity } from "./scaffold";
import { openSetupPage, type SetupPage } from "./setup-page";
import { openInBrowser } from "@traice/local-app/open-browser";
import { checkStorage, parseStorageDetails, type StorageDetails } from "@traice/local-app/storage-details";

const STORAGE_WAIT_MS = 30 * 60_000;
const SYSTEM_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

export interface SetupOptions {
  readonly createBucket?: string;
  readonly directory: string;
  readonly marketplaceApiBaseUrl: string;
  readonly name?: string;
  readonly openBrowser: boolean;
  /** False with --no-account: record now, connect an account another day. */
  readonly connectAccount: boolean;
  readonly reconnect: boolean;
  readonly version: string;
}

export interface SetupOutcome {
  /** Has an access key for Traice, so rules and progress can be checked there. */
  readonly isConnected: boolean;
  /** Something the background service reads at startup changed, so it has to restart. */
  readonly changed: boolean;
  readonly page?: SetupPage;
  readonly setupUrl?: string;
}

const say = (line: string): void => console.log(line);

/** For a computer with no browser: the same values, from the shell that runs setup. */
const storageFromEnvironment = (environment: NodeJS.ProcessEnv): StorageDetails | undefined => {
  if (!environment.TRAICER_STORAGE_ACCESS_KEY_ID) return undefined;
  return parseStorageDetails({
    accessKeyId: environment.TRAICER_STORAGE_ACCESS_KEY_ID,
    bucket: environment.TRAICER_STORAGE_BUCKET,
    endpoint: environment.TRAICER_STORAGE_ENDPOINT,
    kind: "other",
    region: environment.TRAICER_STORAGE_REGION ?? "auto",
    secretAccessKey: environment.TRAICER_STORAGE_SECRET_ACCESS_KEY,
    sessionToken: environment.TRAICER_STORAGE_SESSION_TOKEN,
  });
};

/** Uses the person's own Cloudflare sign-in. It only runs when they pass --create-bucket. */
const createR2Bucket = async (name: string, accountId: string): Promise<void> => {
  const [wrangler] = findWranglerExecutables();
  if (!wrangler) throw new Error("Traicer needs Cloudflare's wrangler command to make a bucket. Create one on the page instead.");
  const child = Bun.spawn([wrangler, "r2", "bucket", "create", name], {
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId },
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  });
  const [code, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0 && !/already (?:exists|own)/iu.test(`${output}${errors}`)) {
    throw new Error(`Cloudflare couldn't create the bucket ${name}. Create it on the page instead, or check that R2 is switched on for your account.`);
  }
};

const cloudflareDefaults = async (createBucket: string | undefined) => {
  const discovery = await discoverWranglerIdentity();
  const accounts = discovery.status === "authenticated" ? discovery.identity.accounts : [];
  const account = accounts.length === 1 ? accounts[0] : undefined;
  if (createBucket) {
    if (!account) {
      throw new Error("--create-bucket needs wrangler signed in to one Cloudflare account. Leave it out and create the bucket on the page.");
    }
    await createR2Bucket(createBucket, account.id);
    say(`Created the bucket ${createBucket} in ${account.name}.`);
  }
  return {
    ...(account ? { account: account.id } : {}),
    ...(createBucket ? { bucket: createBucket } : {}),
  };
};

/** Managed R2 persists the device-bound connection ID. Temporary S3 keys only exist in memory. */
export const saveStorage = async (
  options: Pick<SetupOptions, "directory" | "marketplaceApiBaseUrl">,
  config: TraicerConfig | undefined,
  details: StorageDetails
): Promise<void> => {
  const managed = "connectionId" in details;
  const storage: TraicerConfig["storage"] = {
    addressingStyle: "path",
    bucket: details.bucket,
    bucketAlias: config?.storage.bucketAlias ?? "existing-s3",
    ...(managed ? { connectionId: details.connectionId } : {}),
    endpoint: details.endpoint,
    prefix: managed ? "traices/" : config?.storage.prefix ?? "traices/",
    provider: config?.storage.provider ?? "existing-s3",
    signingRegion: details.region,
  };
  if (config) {
    await updateTraicerConfig(options.directory, (current) => ({ ...current, storage }));
  } else if (!await promoteIdentity(options.directory, storage)) {
    if (managed) throw new Error("Sign in to Traice Market before choosing a bucket");
    await createScaffold({
      bucket: details.bucket,
      directory: options.directory,
      endpoint: details.endpoint,
      marketplaceApiBaseUrl: options.marketplaceApiBaseUrl,
      region: details.region,
      storage: "existing-s3",
    }, { encryptSecret: encryptWithVarlock });
  }
  await saveLocalSecrets(options.directory, {
    TRAICER_STORAGE_ACCESS_KEY_ID: managed ? "" : details.accessKeyId,
    TRAICER_STORAGE_SECRET_ACCESS_KEY: managed ? "" : details.secretAccessKey,
    TRAICER_STORAGE_SESSION_TOKEN: managed ? "" : details.sessionToken ?? "",
  }, encryptWithVarlock);
};

/**
 * The parts that need the person: their storage key, then their approval. Each is
 * saved as soon as it's done, so running setup again carries on from there.
 */
export const connectThisComputer = async (options: SetupOptions): Promise<SetupOutcome> => {
  const existing = await readExistingScaffold(options.directory);
  let config = existing?.config;
  const identity = config ?? await readIdentity(options.directory);
  const isConnected = identity !== undefined && await hasLocalSecret(options.directory, "TRAICER_MARKETPLACE_CREDENTIAL");
  const hasStorage = config !== undefined && (config.storage.connectionId
    ? isConnected
    : await hasLocalSecret(options.directory, "TRAICER_STORAGE_SECRET_ACCESS_KEY"));
  const needsConnection = options.connectAccount && (!isConnected || options.reconnect);
  if (config?.storage.connectionId && (!isConnected || needsConnection)) {
    throw new Error("Open Traicer with `traicer open` to reconnect your account and choose a Cloudflare bucket for this device.");
  }
  if (hasStorage && !needsConnection) {
    say(isConnected
      ? "Your storage is set up and this computer is connected."
      : "Your storage key is saved. No Traice account is connected.");
    return { changed: false, isConnected };
  }

  const provided = hasStorage ? undefined : storageFromEnvironment(process.env);
  const page = openSetupPage({
    check: checkStorage,
    defaults: hasStorage || provided
      ? {}
      : { ...(config ? { bucket: config.storage.bucket } : {}), ...await cloudflareDefaults(options.createBucket) },
    needsStorage: !hasStorage && !provided,
  });
  try {
    if (provided) {
      await checkStorage(provided);
      await saveStorage(options, config, provided);
    } else if (!hasStorage) {
      say("STORAGE: the person needs to open this page on this computer and paste their storage key:");
      say(`  ${page.url}`);
      say("Waiting for them…");
      if (options.openBrowser) openInBrowser(page.url);
      await saveStorage(options, config, await page.storage(STORAGE_WAIT_MS));
    }
    if (!hasStorage) say("Storage works. The key is encrypted on this computer.");
    config = (await readExistingScaffold(options.directory))?.config;
    if (!config) throw new Error("Traicer couldn't read the settings it just saved");
    if (!needsConnection) {
      page.finish();
      return { changed: true, isConnected, page };
    }

    const request = await requestDevice(config, {
      name: (options.name ?? hostname().replace(/\.local$/u, "")).slice(0, 80) || "My computer",
      system: SYSTEM_NAMES[process.platform] ?? process.platform,
      version: options.version,
    });
    page.showConnection({
      fingerprint: config.device.signerKeyId,
      userCode: request.userCode,
      verificationUrl: request.verificationUrl,
    });
    say("ACCOUNT: the person needs to open this page, on any device, and approve this computer:");
    say(`  ${request.verificationUrl}`);
    say(`  Code: ${request.userCode}`);
    say(`  Fingerprint: ${config.device.signerKeyId}`);
    say("Waiting for them. The code lasts ten minutes…");
    // After the storage step their browser already shows this page's link.
    if (options.openBrowser && (hasStorage || provided)) openInBrowser(request.verificationUrl);
    const deviceId = await waitForApproval(config, request);
    await saveLocalSecrets(options.directory, { TRAICER_MARKETPLACE_CREDENTIAL: request.credential }, encryptWithVarlock);
    await updateTraicerConfig(options.directory, ({ marketplace: { apiBaseUrl }, ...current }) => ({
      ...current,
      device: { ...current.device, id: deviceId },
      // The rules belong to the account, so they're agreed again after a new approval.
      marketplace: { apiBaseUrl },
    }));
    say("Approved. This computer is connected.");
    return { changed: true, isConnected: true, page, setupUrl: new URL("/seller/onboarding", request.verificationUrl).href };
  } catch (error) {
    await page.stop();
    throw error;
  }
};

export const HOW_TO_RECORD = "To record: run `traicer project link` once in a project, then start the agent with `traicer run -- claude` (or codex, or opencode).";

const STEP_LABELS = {
  capture: "Recording rules sent",
  credential: "Access key",
  device: "Computer connected",
  dryRun: "Test run passed",
  profile: "Profile for buyers",
  storage: "Storage works",
} as const satisfies Record<keyof SetupProgress["steps"], string>;

export const formatSetupProgress = (progress: SetupProgress): string => {
  const entries = Object.entries(progress.steps) as [keyof typeof STEP_LABELS, boolean][];
  const technical = entries.filter(([step]) => step !== "profile").every(([, done]) => done);
  return [
    `Traice says, for ${progress.organisation}:`,
    ...entries.map(([step, done]) => `  ${done ? "done   " : "not yet"}  ${STEP_LABELS[step]}`),
    "",
    ...(progress.steps.profile || !progress.nextUrl
      ? []
      : [`One step left for the person, because they confirm which work they may sell: ${progress.nextUrl}`]),
    ...(technical
      ? [HOW_TO_RECORD]
      : ["Something isn't finished. Run `traicer setup` again, then `traicer status` if it still isn't."]),
  ].join("\n");
};
