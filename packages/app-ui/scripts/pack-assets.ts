import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

const dist = resolve(import.meta.dir, "..", "dist");
await rm(resolve(dist, "assets.js"), { force: true });
const assets: Record<string, { readonly body: string; readonly type: string }> = {};
for (const name of (await readdir(dist)).sort()) {
  const type = TYPES[extname(name)];
  if (!type) throw new Error(`The app has a file Traicer doesn't know how to serve: ${name}`);
  const body = await readFile(resolve(dist, name), "utf8");
  if (name === "index.html" && /<script(?![^>]*\ssrc=)|\sstyle=|\son[a-z]+=/i.test(body)) {
    throw new Error("The page has code inside it, which its own security policy would block");
  }
  assets[name === "index.html" ? "/" : `/${name}`] = { body, type };
}
if (!assets["/"] || !assets["/app.js"] || !assets["/app.css"]) throw new Error("The app wasn't built");
await writeFile(resolve(dist, "assets.js"), `export const assets = ${JSON.stringify(assets)};\n`);
