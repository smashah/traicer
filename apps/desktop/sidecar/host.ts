import type { AppHost } from "@traice/local-app";

import type { Native } from "./native";
import type { RecorderProcess } from "./recorder";
import type { DesktopSettingsStore } from "./settings";

/** The app on a computer with the desktop version: secrets in the system's password store, everything else the same. */
export const createDesktopHost = ({ native, openInBrowser, recorder, settings }: {
  readonly native: Native;
  readonly openInBrowser: (url: string) => void;
  readonly recorder: RecorderProcess;
  readonly settings: DesktopSettingsStore;
}): AppHost => ({
  desktop: {
    checkForUpdate: async () => {
      const version = await native.ask("update_check");
      return version ? { available: true, version } : { available: false };
    },
    installUpdate: async () => {
      // The app restarts itself afterwards, so let a recording finish first.
      await recorder.stop();
      await native.ask("update_install");
    },
    read: async () => ({
      certificateTrusted: await native.ask("certificate_trusted"),
      opensAtLogin: await native.ask("opens_at_login"),
    }),
    setCertificateTrusted: async (isTrusted) => {
      const wasRunning = await recorder.connection() !== undefined;
      // Nothing may be using the certificate while it's taken away.
      if (!isTrusted) await recorder.stop();
      try {
        await native.ask("set_certificate_trusted", isTrusted);
      } finally {
        if (wasRunning) await recorder.start();
      }
    },
    setOpensAtLogin: async (opens) => {
      await native.ask("set_opens_at_login", opens);
    },
  },
  forgetAccount: settings.forgetAccount,
  forgetCloudflareStorage: settings.forgetCloudflareStorage,
  load: settings.loadIdentity,
  prepareIdentity: settings.prepareIdentity,
  openInBrowser,
  recorder,
  saveAccount: settings.saveAccount,
  saveAgentInstructions: (agentInstructions) =>
    settings.saveSettings((current) => ({ ...current, privacy: { ...current.privacy, agentInstructions } })),
  saveRecordingRules: (recordingRules) =>
    settings.saveSettings((current) => ({ ...current, marketplace: { ...current.marketplace, recordingRules } })),
  saveStorage: settings.saveStorage,
  saveCloudflareStorage: settings.saveStorage,
  stamp: async () => settings.stamp(),
});
