/** What only the native part of the app can do. See `src-tauri/src/native.rs`. */
export interface NativeRequests {
  readonly certificate_trusted: { readonly answer: boolean; readonly ask: undefined };
  /** Traicer's own certificate for the proxy. It's made the first time it's needed. */
  readonly certificates: {
    readonly answer: { readonly certificatePem: string; readonly privateKeyPem: string };
    readonly ask: undefined;
  };
  readonly opens_at_login: { readonly answer: boolean; readonly ask: undefined };
  readonly set_certificate_trusted: { readonly answer: null; readonly ask: boolean };
  readonly set_opens_at_login: { readonly answer: null; readonly ask: boolean };
  readonly update_check: { readonly answer: string | null; readonly ask: undefined };
  readonly update_install: { readonly answer: null; readonly ask: undefined };
  readonly vault_read: { readonly answer: string | null; readonly ask: VaultKey };
  /** `null` removes it. */
  readonly vault_write: { readonly answer: null; readonly ask: { readonly key: VaultKey; readonly value: string | null } };
}

/** Everything Traicer keeps in the system's own password store. The first five are from earlier versions. */
export type VaultKey =
  | "capture-config-v1"
  | "device-signing-private-key"
  | "marketplace-credential"
  | "storage-secret-access-key"
  | "trace-wrapping-key"
  | "settings-v2"
  | "storage-access-v2";

export type NativeEvent = "pause" | "quit" | "resume";
type Name = keyof NativeRequests;

export interface Native {
  readonly ask: <T extends Name>(
    ...request: NativeRequests[T]["ask"] extends undefined ? [name: T] : [name: T, value: NativeRequests[T]["ask"]]
  ) => Promise<NativeRequests[T]["answer"]>;
}

const EVENTS = new Set<string>(["pause", "quit", "resume"] satisfies NativeEvent[]);

/**
 * Talks to the native part over this program's own input and output, one line of
 * JSON at a time. Secrets pass through here, so nothing on this path is logged,
 * and no other program can listen in.
 */
export const connectNative = (options: {
  readonly input: AsyncIterable<Uint8Array>;
  /** The native part has gone, or asked for something. */
  readonly onEvent: (event: NativeEvent) => void;
  readonly write: (line: string) => void;
}): Native => {
  const waiting = new Map<number, { readonly fail: (error: Error) => void; readonly settle: (value: unknown) => void }>();
  let last = 0;

  const receive = (line: string): void => {
    let message: Readonly<Record<string, unknown>>;
    try {
      message = JSON.parse(line) as Readonly<Record<string, unknown>>;
    } catch {
      return;
    }
    if (typeof message.event === "string") {
      if (EVENTS.has(message.event)) options.onEvent(message.event as NativeEvent);
      return;
    }
    const request = waiting.get(Number(message.id));
    if (!request) return;
    waiting.delete(Number(message.id));
    if (typeof message.error === "string") request.fail(new Error(message.error));
    else request.settle(message.result ?? null);
  };

  void (async () => {
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of options.input) {
      text += decoder.decode(chunk, { stream: true });
      for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
        receive(text.slice(0, end));
        text = text.slice(end + 1);
      }
    }
  })().catch(() => undefined).finally(() => {
    for (const { fail } of waiting.values()) fail(new Error("Traicer is closing"));
    waiting.clear();
    options.onEvent("quit");
  });

  return {
    ask: (name, value?) => new Promise((settle, fail) => {
      last += 1;
      waiting.set(last, { fail, settle: settle as (answer: unknown) => void });
      options.write(JSON.stringify({ id: last, method: name, ...(value === undefined ? {} : { value }) }));
    }),
  };
};
