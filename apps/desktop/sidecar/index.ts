/** One program that is either the app or its recorder, so the desktop app carries only one. */
const [mode, directory, version] = process.argv.slice(2);
if (mode === "app" && directory) {
  const { runApp } = await import("./app");
  await runApp({ directory, version: version ?? "0.0.0" });
} else if (mode === "recorder") {
  await import("@traice/daemon/main");
} else {
  throw new Error("This program is part of the Traicer app. Open Traicer instead.");
}
