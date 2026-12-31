import type { BootstrapV2 } from "@traice/api-contract";
import { bytesToBase64Url } from "@traice/crypto";
import type { RecorderConnection } from "@traice/local-app";

import type { DesktopComputer } from "./settings";

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 10_000;
const TARGET_HOSTS = ["api.openai.com", "api.anthropic.com"];

export interface Certificates {
  readonly certificatePem: string;
  readonly privateKeyPem: string;
}

export const recorderBootstrap = (
  { secrets, settings }: DesktopComputer,
  controlToken: string,
  certificates?: Certificates
): BootstrapV2 => {
  const { storage } = settings;
  const access = storage.connectionId ? { connectionId: storage.connectionId } : secrets.storage;
  if (!access || (storage.connectionId && !secrets.marketplaceCredential)) {
    throw new Error("Storage isn't connected");
  }
  return {
    capture: {
      adapters: settings.capture.adapters.map((adapter) => ({ ...adapter, allowedPaths: [...adapter.allowedPaths] })),
      agentInstructions: settings.privacy?.agentInstructions ?? "on-request",
      bucketAlias: storage.bucketAlias,
      deviceId: settings.device.id,
      legacyAdapterCapability: settings.capability,
      legacyClient: settings.client,
      marketplace: {
        apiBaseUrl: settings.marketplace.apiBaseUrl,
        ...(secrets.marketplaceCredential ? { credential: secrets.marketplaceCredential } : {}),
      },
      policy: {
        capturePolicyId: settings.marketplace.recordingRules?.capturePolicyId ?? "strict-default",
        pipelineVersion: "otel-genai/1",
        policyVersion: settings.marketplace.recordingRules?.policyVersion ?? "1",
        redactionProfile: "strict-default",
      },
      ...(certificates ? { proxyTls: { ...certificates, targetHosts: TARGET_HOSTS } } : {}),
      signerKeyId: settings.device.signerKeyId,
      signingPrivateKey: secrets.signingPrivateKey,
      storage: {
        ...access,
        addressingStyle: storage.addressingStyle,
        bucket: storage.bucket,
        endpoint: storage.endpoint,
        prefix: storage.prefix,
        signingRegion: storage.signingRegion,
        storageCapabilityProfileId: `s3-compatible:${storage.provider}`,
      },
    },
    controlToken,
    protocolVersion: 2,
    vaultKey: secrets.vaultKey,
  };
};

const firstLine = async (output: ReadableStream<Uint8Array>): Promise<string> => {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of output) {
    text += decoder.decode(chunk, { stream: true });
    const end = text.indexOf("\n");
    if (end >= 0) return text.slice(0, end);
  }
  return "";
};

/** Runs the recorder beside the app, as a process of its own, and hands it its secrets once through its input. */
export const createRecorderProcess = (options: {
  readonly certificates: () => Promise<Certificates | undefined>;
  /** This same program, asked to be the recorder. */
  readonly command: readonly string[];
  readonly computer: () => Promise<DesktopComputer | undefined>;
  readonly directory: string;
}) => {
  let running: { readonly child: Bun.Subprocess<"pipe", "pipe", "ignore">; readonly connection: RecorderConnection } | undefined;
  let changing: Promise<void> = Promise.resolve();
  // Turning it off and on quickly must never leave two behind.
  const oneAtATime = (work: () => Promise<void>): Promise<void> => {
    const next = changing.then(work, work);
    changing = next.catch(() => undefined);
    return next;
  };

  const start = async (): Promise<void> => {
    if (running) return;
    const computer = await options.computer();
    if (!computer) throw new Error("Storage isn't connected");
    const controlToken = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const bootstrap = recorderBootstrap(computer, controlToken, await options.certificates().catch(() => undefined));
    const child = Bun.spawn([...options.command], {
      cwd: options.directory,
      stderr: "ignore",
      stdin: "pipe",
      stdout: "pipe",
      windowsHide: true,
    });
    child.stdin.write(`${JSON.stringify(bootstrap)}\n`);
    await child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const line = await Promise.race([
        firstLine(child.stdout),
        new Promise<string>((settle) => { timer = setTimeout(() => settle(""), START_TIMEOUT_MS); }),
      ]);
      const ready = JSON.parse(line || "{}") as { readonly controlPort?: unknown; readonly gatewayPort?: unknown; readonly proxyPort?: unknown; readonly type?: unknown };
      if (ready.type !== "ready" || typeof ready.controlPort !== "number" || typeof ready.gatewayPort !== "number") {
        throw new Error("The recorder didn't start");
      }
      running = {
        child,
        connection: {
          controlBaseUrl: `http://127.0.0.1:${ready.controlPort}`,
          controlToken,
          gatewayBaseUrl: `http://127.0.0.1:${ready.gatewayPort}`,
          ...(typeof ready.proxyPort === "number"
            ? { proxyUrl: `http://traicer:${computer.settings.capability}@127.0.0.1:${ready.proxyPort}` }
            : {}),
        },
      };
    } catch (error) {
      child.kill();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    void child.exited.then(() => {
      if (running?.child === child) running = undefined;
    });
  };

  const stop = async (): Promise<void> => {
    if (!running) return;
    const { child, connection } = running;
    running = undefined;
    // Asked first, so a recording that is being saved can finish.
    await fetch(`${connection.controlBaseUrl}/v1/control/shutdown`, {
      headers: { authorization: `Bearer ${connection.controlToken}` },
      method: "POST",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
    const hasStopped = await Promise.race([child.exited.then(() => true), Bun.sleep(STOP_TIMEOUT_MS).then(() => false)]);
    if (!hasStopped) child.kill();
  };

  return {
    connection: async (): Promise<RecorderConnection | undefined> => running?.connection,
    start: () => oneAtATime(start),
    stop: () => oneAtATime(stop),
  };
};

export type RecorderProcess = ReturnType<typeof createRecorderProcess>;
