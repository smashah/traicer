import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";

import { SESSION_HEADER } from "../src/contract";
import { startTestApp } from "./support";

let app: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  app = await startTestApp();
});
afterAll(() => app.end());

const status = async (path: string, init: RequestInit = {}): Promise<number> =>
  (await fetch(`${app.base()}${path}`, init)).status;
const signedIn = (headers: Record<string, string> = {}) => ({ [SESSION_HEADER]: app.session(), ...headers });

/** fetch() won't lie about where it's going, so this writes the request by hand. */
const raw = (lines: readonly string[]): Promise<string> =>
  new Promise((settle, fail) => {
    const socket = connect(app.app().port, "127.0.0.1", () => socket.write(`${lines.join("\r\n")}\r\nconnection: close\r\n\r\n`));
    let answer = "";
    socket.on("data", (data) => { answer += String(data); });
    socket.on("end", () => settle(answer.split("\r\n")[0]!));
    socket.on("error", fail);
  });

describe("who may talk to the app", () => {
  test("only programs on this computer can reach it", async () => {
    const { networkInterfaces } = await import("node:os");
    const outside = Object.values(networkInterfaces()).flat().find((address) => address && !address.internal && address.family === "IPv4");
    if (!outside) return;
    await expect(fetch(`http://${outside.address}:${app.app().port}/`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
  });

  test("refuses another name that points at this computer", async () => {
    const { port } = app.app();
    const secret = `${SESSION_HEADER}: ${app.session()}`;
    expect(await raw(["GET /api/overview HTTP/1.1", `host: 127.0.0.1:${port}`, secret])).toContain("200");
    for (const host of [`evil.example:${port}`, `localhost:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`, `127.0.0.1.evil.example:${port}`]) {
      expect(await raw(["GET /api/overview HTTP/1.1", `host: ${host}`, secret])).toContain("403");
      expect(await raw(["GET / HTTP/1.1", `host: ${host}`])).toContain("403");
    }
  });

  test("refuses requests from other pages, even with the right secret", async () => {
    const own = app.base();
    expect(await status("/api/scan", { body: "{}", headers: signedIn({ origin: own }), method: "POST" })).toBe(200);
    for (const origin of ["https://evil.example", "null", "http://127.0.0.1:1", own.replace("127.0.0.1", "localhost"), `${own}.evil.example`]) {
      expect(await status("/api/overview", { headers: signedIn({ origin }) })).toBe(403);
      expect(await status("/api/scan", { body: "{}", headers: signedIn({ origin }), method: "POST" })).toBe(403);
    }
    for (const site of ["cross-site", "same-site"]) {
      expect(await status("/api/overview", { headers: signedIn({ "sec-fetch-site": site }) })).toBe(403);
    }
    // A browser that hides where a change came from isn't believed.
    expect(await status("/api/scan", { body: "{}", headers: signedIn({ "sec-fetch-mode": "cors" }), method: "POST" })).toBe(403);
  });

  test("answers nothing without the secret, and never sends it back", async () => {
    const paths = [
      "/api/overview", "/api/projects", "/api/settings", "/api/traces", "/api/requests",
      `/api/chats/${"a".repeat(64)}/preview`, `/api/chats/${"a".repeat(64)}/messages/0`,
    ];
    for (const path of paths) {
      expect(await status(path)).toBe(401);
      expect(await status(path, { headers: { [SESSION_HEADER]: "x".repeat(43) } })).toBe(401);
      expect(await status(path, { headers: { cookie: `${SESSION_HEADER}=${app.session()}` } })).toBe(401);
      expect(await status(`${path}?session=${app.session()}`)).toBe(401);
    }
    for (const path of ["/api/chats", "/api/chats/choose", "/api/save", "/api/storage", "/api/sign-in", "/api/sign-out", "/api/files", "/api/words", "/api/link", "/api/settings", "/api/scan", "/api/step"]) {
      expect(await status(path, { body: "{}", method: "POST" })).toBe(401);
    }
    const overview = await fetch(`${app.base()}/api/overview`, { headers: signedIn() });
    expect(overview.headers.get("set-cookie")).toBeNull();
    expect(await overview.text()).not.toContain(app.session());
  });

  test("a window's ticket works once", async () => {
    const ticket = app.app().windowUrl().split("ticket=")[1];
    const redeem = () => status("/api/session", { body: JSON.stringify({ ticket }), method: "POST" });
    expect(await redeem()).toBe(200);
    expect(await redeem()).toBe(403);
    expect(await status("/api/session", { body: JSON.stringify({ ticket: "guess" }), method: "POST" })).toBe(403);
    expect(await status("/api/session", { body: JSON.stringify({ ticket: ["guess"] }), method: "POST" })).toBe(403);
  });

  test("only the traicer command can ask for a window", async () => {
    const open = (authorization?: string) =>
      fetch(`${app.base()}/api/open`, { headers: authorization ? { authorization } : {}, method: "POST" });
    expect((await open()).status).toBe(403);
    expect((await open(`Bearer ${app.session()}`)).status).toBe(403);
    expect(await status("/api/close", { method: "POST" })).toBe(403);
    const answer = await open(`Bearer ${app.app().openerSecret}`);
    // The ticket sits after the #, which browsers never send anywhere.
    expect((await answer.json() as { url: string }).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#ticket=[\w-]{43}$/);
  });

  test("every answer carries the strict rules, including refusals", async () => {
    for (const [path, init] of [
      ["/", {}], ["/api/overview", {}], ["/nothing-here", {}], ["/signed-in?state=x&code=y", {}],
      ["/api/overview", { headers: { origin: "https://evil.example" } }],
    ] as const) {
      const { headers } = await fetch(`${app.base()}${path}`, init);
      const policy = headers.get("content-security-policy") ?? "";
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("connect-src 'self'");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).not.toContain("unsafe");
      expect(headers.get("access-control-allow-origin")).toBeNull();
      expect(headers.get("cache-control")).toBe("no-store");
      expect(headers.get("x-content-type-options")).toBe("nosniff");
      expect(headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  test("a mistake never says what went wrong inside", async () => {
    for (const body of ["{", "[]", "null", JSON.stringify({ filter: "x" }), "x".repeat(300_000)]) {
      const answer = await fetch(`${app.base()}/api/chats/choose`, { body, headers: signedIn(), method: "POST" });
      expect(answer.status).toBe(400);
      expect(Object.keys(await answer.json() as object).sort()).toEqual(["code", "message"]);
    }
    for (const key of ["..%2f..%2fetc%2fpasswd", "a", "A".repeat(64)]) {
      expect(await status(`/api/chats/${key}/preview`, { headers: signedIn() })).toBe(404);
    }
    expect(await status("/api/link", { body: JSON.stringify({ name: "https://evil.example" }), headers: signedIn(), method: "POST" })).toBe(400);
    expect(await status("/api/link", { body: JSON.stringify({ name: "constructor" }), headers: signedIn(), method: "POST" })).toBe(400);
  });
});
