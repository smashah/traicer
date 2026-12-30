import { bytesToBase64Url, constantTimeEqual } from "@traice/crypto";

import { SESSION_HEADER } from "./contract";

const TICKET_SECONDS = 60;
const MAX_SESSIONS = 50;

const secret = (): string => bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));

/**
 * Decides who may talk to the app. Any website can send requests to an address on
 * this computer, and any program can open its port, so three things must be right:
 * the address the browser thinks it's talking to, the page that is asking, and a
 * secret that only a window Traicer opened has.
 *
 * The secret travels in a header, not a cookie. Cookies for 127.0.0.1 are shared
 * by every program that serves pages there.
 */
export const createAccess = (now: () => number = Date.now) => {
  // Lets the `traicer` command ask for a window. It's kept in a file only the owner can read.
  const openerSecret = secret();
  const tickets = new Map<string, number>();
  const sessions = new Set<string>();

  return {
    /** A single-use ticket for one window. It goes in the address, so it lasts a minute and works once. */
    createTicket: (): string => {
      const ticket = secret();
      for (const [other, expiresAt] of tickets) if (expiresAt <= now()) tickets.delete(other);
      tickets.set(ticket, now() + TICKET_SECONDS * 1000);
      return ticket;
    },
    hasSession: (request: Request): boolean => {
      const given = request.headers.get(SESSION_HEADER) ?? "";
      let isKnown = false;
      for (const session of sessions) if (constantTimeEqual(given, session)) isKnown = true;
      return isKnown;
    },
    isOpener: (request: Request): boolean =>
      constantTimeEqual(request.headers.get("authorization") ?? "", `Bearer ${openerSecret}`),
    openerSecret,
    /** Swaps a ticket for the secret that window will use from then on. */
    redeem: (ticket: string): string | undefined => {
      const expiresAt = tickets.get(ticket);
      tickets.delete(ticket);
      if (expiresAt === undefined || expiresAt <= now()) return undefined;
      const session = secret();
      sessions.add(session);
      if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.values().next().value!);
      return session;
    },
  };
};

export type Access = ReturnType<typeof createAccess>;

export type AddressProblem = "host" | "origin";

/** Checks that a request was meant for this app and comes from one of its own pages. */
export const addressProblem = (request: Request, port: number): AddressProblem | undefined => {
  const address = `127.0.0.1:${port}`;
  // Another site can point its own name at this computer; the name gives it away.
  if (request.headers.get("host") !== address) return "host";
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== `http://${address}`) return "origin";
  // Browsers always send Origin with a request that changes something.
  if (origin === null && request.method !== "GET" && request.headers.has("sec-fetch-mode")) return "origin";
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return "origin";
  return undefined;
};

export const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
  ].join("; "),
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=()",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;
