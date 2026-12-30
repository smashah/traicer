import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const targets = {
  "darwin-arm64": ["bun-darwin-arm64", "aarch64-apple-darwin", ""],
  "darwin-x64": ["bun-darwin-x64", "x86_64-apple-darwin", ""],
  "linux-arm64": ["bun-linux-arm64", "aarch64-unknown-linux-gnu", ""],
  "linux-x64": ["bun-linux-x64", "x86_64-unknown-linux-gnu", ""],
  "win32-x64": ["bun-windows-x64", "x86_64-pc-windows-msvc", ".exe"],
} as const;

// `--target <rust target>` builds for another computer, as a release does.
const wanted = process.argv.includes("--target") ? process.argv[process.argv.indexOf("--target") + 1] : undefined;
const selected = wanted
  ? Object.values(targets).find(([, rust]) => rust === wanted)
  : targets[`${process.platform}-${process.arch}` as keyof typeof targets];
if (!selected) throw new Error(`Unsupported desktop sidecar target: ${wanted ?? `${process.platform}-${process.arch}`}`);
const [bunTarget, rustTarget, extension] = selected;
const output = resolve(import.meta.dir, `../src-tauri/binaries/traicer-daemon-${rustTarget}${extension}`);
await mkdir(dirname(output), { recursive: true });
// The app's own pages are packed into the program.
const pages = Bun.spawn(["pnpm", "run", "build"], {
  cwd: resolve(import.meta.dir, "../../../packages/app-ui"),
  stderr: "inherit",
  stdout: "inherit",
});
if ((await pages.exited) !== 0) throw new Error("The app's pages couldn't be built");
const processResult = Bun.spawn([
  "bun",
  "build",
  resolve(import.meta.dir, "../sidecar/index.ts"),
  "--compile",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  `--target=${bunTarget}`,
  `--outfile=${output}`,
], { stderr: "inherit", stdout: "inherit" });
if ((await processResult.exited) !== 0) throw new Error("The desktop program couldn't be compiled");
