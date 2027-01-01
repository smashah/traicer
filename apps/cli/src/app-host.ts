import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { type AppHost, type ComputerSecrets, SettingsProblem, type StorageDetails } from "@traice/local-app";
import { openInBrowser } from "@traice/local-app/open-browser";

import { saveAgentInstructionsSetting, updateTraicerConfig } from "./config";
import { locateDaemon } from "./daemon-locator";
import { waitForDaemonStop } from "./lifecycle";
import { saveLocalSecrets } from "./local-secrets";
import {
  createIdentity, encryptWithVarlock, IDENTITY_FILE, readExistingScaffold, readIdentity,
  updateIdentity, upgradeManagedSecretSchema, varlockCommand,
} from "./scaffold";
import { saveStorage } from "./setup";

const SECRETS_COMMAND = "__app-secrets";

interface AppSecrets extends ComputerSecrets {
  readonly controlToken: string;
}

/**
 * Bun loads `.env.local` from the folder a program starts in. Started in Traicer's
 * own folder, that hands Varlock the still-encrypted values as if they were the
 * real ones, so Traicer's processes start somewhere else and without them.
 */
export const cleanEnvironment = (environment: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !/^varlock\(/.test(entry[1])
    )
  );

/** Run by Varlock, which has put the decrypted values in this process's environment. */
export const printAppSecrets = (): void => {
  // Another Traicer process reads this. It must never end up on someone's screen.
  if (process.stdout.isTTY) throw new Error("This command is only for Traicer itself");
  const value = (name: string) => process.env[name] || undefined;
  const [accessKeyId, secretAccessKey, sessionToken, marketplaceCredential] = [
    value("TRAICER_STORAGE_ACCESS_KEY_ID"),
    value("TRAICER_STORAGE_SECRET_ACCESS_KEY"),
    value("TRAICER_STORAGE_SESSION_TOKEN"),
    value("TRAICER_MARKETPLACE_CREDENTIAL"),
  ];
  const [controlToken, signingPrivateKey, vaultKey] = [
    value("TRAICER_CONTROL_TOKEN"),
    value("TRAICER_SIGNING_PRIVATE_KEY"),
    value("TRAICER_VAULT_KEY"),
  ];
  if (!controlToken || !signingPrivateKey || !vaultKey) throw new Error("Traicer's own keys are missing");
  const secrets: AppSecrets = {
    controlToken,
    ...(marketplaceCredential ? { marketplaceCredential } : {}),
    signingPrivateKey,
    ...(accessKeyId && secretAccessKey
      ? { storage: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } }
      : {}),
    vaultKey,
  };
  process.stdout.write(JSON.stringify(secrets));
};

/** The app on a computer where Traicer runs from the command line: settings in a folder, secrets encrypted by Varlock. */
export const createFileHost = (options: {
  readonly cliPath: string;
  readonly directory: string;
  readonly marketplaceApiBaseUrl: string;
}): AppHost => {
  const { directory } = options;
  let controlToken: string | undefined;

  const resolveSecrets = async (): Promise<AppSecrets> => {
    await upgradeManagedSecretSchema(directory);
    const child = Bun.spawn([
      ...varlockCommand("run", "--path", directory, "--inject", "vars", "--no-redact-stdout", "--"),
      process.execPath, options.cliPath, SECRETS_COMMAND,
    ], {
      cwd: dirname(options.cliPath),
      env: cleanEnvironment(process.env),
      stderr: "ignore",
      stdin: "ignore",
      stdout: "pipe",
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (code !== 0) throw new Error("Traicer couldn't open its encrypted settings");
    const secrets = JSON.parse(output) as AppSecrets;
    controlToken = secrets.controlToken;
    return secrets;
  };

  const connection = async () => {
    if (!controlToken) return undefined;
    const daemon = await locateDaemon(directory, controlToken).catch(() => undefined);
    return daemon ? { controlBaseUrl: daemon.controlBaseUrl, controlToken } : undefined;
  };

  const changedAt = (name: string): Promise<number> =>
    stat(resolve(directory, name)).then(({ mtimeMs }) => mtimeMs, () => 0);

  const store = async (details: StorageDetails): Promise<void> => {
    const existing = await readExistingScaffold(directory);
    await saveStorage(options, existing?.config, details);
  };
  const forgetCloudflareStorage = async (): Promise<void> => {
    await updateTraicerConfig(directory, ({ storage: { connectionId: _id, ...storage }, ...settings }) => ({
      ...settings,
      storage,
    }));
  };

  return {
    stamp: async () =>
      (await Promise.all([changedAt("traicer.config.json"), changedAt(IDENTITY_FILE), changedAt(".env.local")])).join(":"),
    forgetAccount: async () => {
      await saveLocalSecrets(directory, { TRAICER_MARKETPLACE_CREDENTIAL: "" }, encryptWithVarlock);
      await updateIdentity(directory, ({ marketplace: { apiBaseUrl }, ...current }) => ({
        ...current,
        marketplace: { apiBaseUrl },
      }));
    },
    forgetCloudflareStorage,
    load: async () => {
      const settings = (await readExistingScaffold(directory))?.config ?? await readIdentity(directory);
      if (!settings) return undefined;
      const { controlToken: _controlToken, ...secrets } = await resolveSecrets().catch(async () => {
        // A long-running bunx session can outlive the cached CLI used to unlock settings.
        if (!await Bun.file(options.cliPath).exists()) {
          throw new SettingsProblem("Traicer’s command files are missing. Run the same command you used to open Traicer, then return to this tab.");
        }
        throw new SettingsProblem("Traicer couldn’t unlock its settings. If Varlock asks for permission, approve the request on this computer.");
      });
      return { secrets, settings };
    },
    openInBrowser,
    prepareIdentity: () => createIdentity(options),
    recorder: {
      connection,
      start: async () => {
        if (await connection()) return;
        const child = Bun.spawn(
          [process.execPath, options.cliPath, "start", "--detach", "--directory", directory],
          {
            cwd: dirname(options.cliPath),
            env: cleanEnvironment(process.env),
            stderr: "ignore",
            stdin: "ignore",
            stdout: "ignore",
          }
        );
        if (await child.exited !== 0) throw new Error("The recorder didn't start");
      },
      stop: async () => {
        const running = await connection();
        if (!running) return;
        const headers = { authorization: `Bearer ${running.controlToken}` };
        await fetch(`${running.controlBaseUrl}/v1/control/shutdown`, { headers, method: "POST" });
        await waitForDaemonStop(async () => !await connection());
      },
    },
    saveAccount: async ({ credential, deviceId }) => {
      await saveLocalSecrets(directory, { TRAICER_MARKETPLACE_CREDENTIAL: credential }, encryptWithVarlock);
      await updateIdentity(directory, ({ marketplace: { apiBaseUrl }, ...current }) => ({
        ...current,
        device: { ...current.device, id: deviceId },
        marketplace: { apiBaseUrl },
      }));
    },
    saveAgentInstructions: (setting) => saveAgentInstructionsSetting(directory, setting),
    saveRecordingRules: async (recordingRules) => {
      await updateIdentity(directory, (current) => ({
        ...current,
        marketplace: { ...current.marketplace, recordingRules },
      }));
    },
    saveStorage: store,
    saveCloudflareStorage: store,
  };
};
