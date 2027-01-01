import type { AppOverview } from "@traice/local-app/contract";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { ApiProblem, get, messageOf, post } from "./api";

const BUSY_MS = 900;
const QUIET_MS = 4_000;

/* ---- Where the person is. Kept after the # so nothing about a chat is ever sent as an address. ---- */

export interface Place {
  readonly page: string;
  readonly query: URLSearchParams;
  readonly rest: string;
}
const readPlace = (): Place => {
  const [path = "", query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const [page = "", ...rest] = path.split("/");
  return { page: page || "home", query: new URLSearchParams(query), rest: decodeURIComponent(rest.join("/")) };
};
export const address = (page: string, options: { readonly query?: Readonly<Record<string, string>>; readonly rest?: string } = {}): string => {
  const query = new URLSearchParams(options.query).toString();
  return `#/${page}${options.rest ? `/${encodeURIComponent(options.rest)}` : ""}${query ? `?${query}` : ""}`;
};
export const go = (to: string): void => {
  location.hash = to.replace(/^#/, "");
};
let currentHash = "";
let currentPlace: Place | undefined;
export const usePlace = (): Place =>
  useSyncExternalStore(
    (listener) => {
      addEventListener("hashchange", listener);
      return () => removeEventListener("hashchange", listener);
    },
    () => {
      if (!currentPlace || currentHash !== location.hash) {
        currentHash = location.hash;
        currentPlace = readPlace();
      }
      return currentPlace;
    }
  );

/* ---- What the local app says is going on. ---- */

interface Overview {
  readonly data: AppOverview;
  readonly refresh: () => Promise<void>;
}
const OverviewContext = createContext<Overview | undefined>(undefined);
export const useOverview = (): Overview => {
  const value = useContext(OverviewContext);
  if (!value) throw new Error("The overview isn't ready");
  return value;
};

const isBusy = (overview: AppOverview | undefined): boolean =>
  overview === undefined || overview.scan.isRunning || overview.check.state === "running"
  || overview.save.state === "running" || ["finishing", "waiting"].includes(overview.account.signIn.phase);

export function OverviewProvider({ children, fallback }: { readonly children: ReactNode; readonly fallback: ReactNode }) {
  const [data, setData] = useState<AppOverview>();
  const latest = useRef<AppOverview | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refresh = useCallback(async () => {
    clearTimeout(timer.current);
    try {
      latest.current = await get<AppOverview>("/overview");
      setData(latest.current);
    } catch {
      // The connection state says why; the last answer stays on screen.
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void refresh(), isBusy(latest.current) ? BUSY_MS : QUIET_MS);
  }, []);
  useEffect(() => {
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);
  const value = useMemo(() => (data ? { data, refresh } : undefined), [data, refresh]);
  return value ? <OverviewContext value={value}>{children}</OverviewContext> : fallback;
}

/* ---- Loading and changing things. ---- */

export interface Loaded<T> {
  readonly data?: T;
  readonly error?: string;
  readonly reload: () => void;
}

/** Loads something, and loads it again when `key` changes. Older answers never replace newer ones. */
export const useLoad = <T,>(load: (signal: AbortSignal) => Promise<T>, key: string, fallback?: string): Loaded<T> => {
  const [state, setState] = useState<{ readonly data?: T; readonly error?: string; readonly key: string }>({ key });
  const [round, setRound] = useState(0);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    const stop = new AbortController();
    latest.current(stop.signal).then(
      (data) => {
        if (!stop.signal.aborted) setState({ data, key });
      },
      (error: unknown) => {
        if (!stop.signal.aborted) setState({ error: messageOf(error, fallback), key });
      }
    );
    return () => stop.abort();
  }, [key, round, fallback]);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  return state.key === key ? { ...state, reload } : { reload };
};

export interface Action {
  readonly clear: () => void;
  readonly error?: string;
  readonly errorCode?: string;
  readonly isBusy: boolean;
  readonly run: (work: () => Promise<unknown>) => Promise<boolean>;
}

/** Runs one thing at a time, and keeps its problem in words. */
export const useAction = (fallback?: string): Action => {
  const { refresh } = useOverview();
  const [isWorking, setIsWorking] = useState(false);
  const [error, setError] = useState<{ code: string; message: string }>();
  const running = useRef(false);
  const run = useCallback(async (work: () => Promise<unknown>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setIsWorking(true);
    setError(undefined);
    try {
      await work();
      await refresh();
      return true;
    } catch (problem) {
      setError({ code: problem instanceof ApiProblem ? problem.code : "unexpected", message: messageOf(problem, fallback) });
      return false;
    } finally {
      running.current = false;
      setIsWorking(false);
    }
  }, [refresh, fallback]);
  const clear = useCallback(() => setError(undefined), []);
  return { clear, ...(error ? { error: error.message, errorCode: error.code } : {}), isBusy: isWorking, run };
};

export const openLink = (name: string): void => {
  void post("/link", { name }).catch(() => undefined);
};
