import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "../src/index.ts");
let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "traicer-open-"));
});
afterAll(async () => {
  await traicer("stop");
  await rm(home, { force: true, recursive: true });
});

const traicer = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    // Its own home, so nothing here can touch the real one.
    env: { HOME: home, PATH: process.env.PATH ?? "", USERPROFILE: home },
    stderr: "pipe",
    stdout: "pipe",
  });
  const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, error, out };
};
const folder = () => join(home, ".config", "traicer");
const descriptor = async () => JSON.parse(await readFile(join(folder(), ".app.json"), "utf8")) as { pid: number; port: number; secret: string };
const addressIn = (out: string): string => /http:\/\/127\.0\.0\.1:\d+\/#ticket=[\w-]+/.exec(out)?.[0] ?? "";

describe("traicer with no command", () => {
  test("opens the app once, gives each window its own ticket, and stops when asked", async () => {
    const first = await traicer("--no-open");
    expect(first.code).toBe(0);
    const running = await descriptor();
    expect(addressIn(first.out)).toContain(`:${running.port}/`);
    // The file lets a program ask for a window, so only its owner may read it.
    if (process.platform !== "win32") expect((await stat(join(folder(), ".app.json"))).mode & 0o777).toBe(0o600);
    expect(first.out).not.toContain(running.secret);
    const page = await fetch(addressIn(first.out).split("#")[0]!);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>Traicer</title>");

    const again = await traicer("open", "--no-open");
    expect((await descriptor()).pid).toBe(running.pid);
    expect(addressIn(again.out)).not.toBe(addressIn(first.out));

    expect((await traicer("stop")).code).toBe(0);
    await expect(fetch(`http://127.0.0.1:${running.port}/`)).rejects.toThrow();
    await expect(stat(join(folder(), ".app.json"))).rejects.toThrow();
  }, 60_000);

  test("doesn't trust a file that others could have changed", async () => {
    if (process.platform === "win32") return;
    const path = join(folder(), ".app.json");
    const asked: string[] = [];
    const impostor = Bun.serve({
      fetch: (request) => {
        asked.push(request.url);
        return Response.json({ url: "http://127.0.0.1:1/#ticket=stolen", version: "0" });
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    await writeFile(path, JSON.stringify({ pid: 1, port: impostor.port, schema: "traicer.app/1", secret: "x" }));
    await chmod(path, 0o666);
    const { out } = await traicer("--no-open");
    expect(asked).toEqual([]);
    expect(out).not.toContain("stolen");
    await impostor.stop(true);
  }, 60_000);

  test("still explains its commands", async () => {
    const { code, out } = await traicer("--help");
    expect(code).toBe(0);
    for (const command of ["open", "setup", "start", "stop"]) expect(out).toContain(command);
  });
});
