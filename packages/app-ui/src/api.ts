import type { Problem } from "@traice/local-app/contract";

const SESSION_HEADER = "x-traicer-session";
const SESSION_KEY = "traicer.session";

/** A problem the local app worded for people. */
export class ApiProblem extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
  }
}

let session: string | null = null;
const listeners = new Set<() => void>();
/** Set when the app has closed, or this window isn't one it opened. */
export type Connection = "closed" | "expired" | "open";
let connection: Connection = "open";

const setConnection = (next: Connection): void => {
  if (next === connection) return;
  connection = next;
  for (const listener of listeners) listener();
};
export const readConnection = (): Connection => connection;
export const watchConnection = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const problemFrom = async (response: Response): Promise<ApiProblem> => {
  const body = await response.json().catch(() => ({})) as Partial<Problem>;
  return new ApiProblem(
    body.code ?? "unexpected",
    body.message ?? "Something went wrong. Try again.",
    response.status
  );
};

/** Swaps the one-time ticket in the address for this window's own secret, and takes it out of the address. */
export const startSession = async (): Promise<void> => {
  const ticket = /(?:^#|&)ticket=([A-Za-z0-9_-]+)/.exec(location.hash)?.[1];
  if (ticket) history.replaceState(null, "", `${location.pathname}#/`);
  try {
    session = sessionStorage.getItem(SESSION_KEY);
    if (!ticket) {
      if (!session) setConnection("expired");
      return;
    }
    const response = await fetch("/api/session", { body: JSON.stringify({ ticket }), method: "POST" });
    if (response.ok) {
      ({ session } = await response.json() as { session: string });
      if (session) sessionStorage.setItem(SESSION_KEY, session);
    } else if (!session) setConnection("expired");
  } catch {
    setConnection("closed");
  }
};

const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { ...init, headers: { [SESSION_HEADER]: session ?? "" } });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    setConnection("closed");
    throw new ApiProblem("closed", "Traicer has closed.", 0);
  }
  if (response.status === 401) setConnection("expired");
  else setConnection("open");
  if (!response.ok) throw await problemFrom(response);
  return await response.json() as T;
};

export const get = <T>(path: string, signal?: AbortSignal): Promise<T> =>
  request<T>(path, signal ? { signal } : {});
export const post = <T = { readonly ok: boolean }>(path: string, body: unknown = {}, signal?: AbortSignal): Promise<T> =>
  request<T>(path, { body: JSON.stringify(body), method: "POST", ...(signal ? { signal } : {}) });
export const upload = <T>(path: string, file: File): Promise<T> =>
  request<T>(path, { body: file, method: "POST" });

export const messageOf = (error: unknown, fallback = "Something went wrong. Try again."): string =>
  error instanceof ApiProblem && error.code !== "unexpected" ? error.message : fallback;
