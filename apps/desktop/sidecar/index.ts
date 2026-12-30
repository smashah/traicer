/** One program that is either the app or its recorder, so the desktop app carries only one. */
const PARENT_CHECK_MS = 2_000;
const [mode, directory, version] = process.argv.slice(2);
if (mode === "app" && directory) {
  const { runApp } = await import("./app");
  await runApp({ directory, version: version ?? "0.0.0" });
} else if (mode === "recorder") {
  // If the app is killed, nobody is left to turn its recorder off, and the next one would start a second.
  const app = process.ppid;
  setInterval(() => {
    try {
      process.kill(app, 0);
    } catch {
      process.kill(process.pid, "SIGTERM");
    }
  }, PARENT_CHECK_MS);
  await import("@traice/daemon/main");
} else {
  throw new Error("This program is part of the Traicer app. Open Traicer instead.");
}
