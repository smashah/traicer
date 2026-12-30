# Architecture

Traicer has three parts. The **recorder** (`apps/daemon`) handles live sessions. The **app** (`packages/local-app`, with its pages in `packages/app-ui`) finds past chats, prepares before-and-after previews, imports chats, and handles storage and sign-in. Each has two hosts that keep its settings and secrets: the CLI, with Varlock-encrypted files, and the desktop app, with the operating system's password store. The recorder and the app are separate processes that share one local database, so reading old chats never slows a live session.

The Tauri shell owns the window, menu, single-instance lifecycle, credential vault, autostart, certificate trust, updates and a crash-loop budget. It runs one bundled program, which serves the app and starts the recorder. The two talk through that program's own standard input and output, one JSON line at a time, and the shell answers a fixed list of questions. No Tauri commands are registered and the window has no capabilities, so a web page can't reach the native side. The window opens only bundled pages and `127.0.0.1`.

## The app's local server

It listens on `127.0.0.1` at a random port. Every request must name that exact address in `Host`, and any `Origin` must match it. A window gets in with a ticket that works once within a minute, swapped for a session secret sent in a header. It isn't a cookie, because cookies for `127.0.0.1` are shared by every program that serves pages there. A strict content security policy allows only the app's own files. Chat text is always written as text.

History folders are opened read-only, links that lead outside them are refused, and files are read as streams. Previews are worked out on request and kept in memory for a few minutes. A chat that is saved goes through the same redaction, encryption, storage check and signing as a live recording, under its own schema versions (`traice.otel-genai.trace/2`, `traice.manifest/4`) with provenance `imported_transcript`. Live recordings keep the versions they had. A one-way code for the tool and session, kept only on this computer, stops a chat from being saved twice.

## Signing in

The app makes the access key, a PKCE verifier and a random state in memory. It then sends Traice the key's hash, the challenge and its `127.0.0.1` return address, signed with the device key. Traice asks the signed-in person, or continues by itself when they signed in for this request, and sends the browser back with a code that works once for a minute. Exchanging it needs the verifier, the access key and another device signature, so a link sent by someone else can't connect a computer. `traicer setup` keeps its typed code for computers without a browser.

## The recorder

The compiled recorder owns three separately authorised loopback surfaces:

- A random-port Hono control API protected by a random bearer capability. It exposes bounded health, status, safe trace summaries, events, diagnostics, pause/resume, marketplace work, dataset commitment, agreement proposal, and delivery preparation.
- A random-port fixed-upstream gateway whose URL includes a separate adapter capability. OpenAI Responses/Chat Completions and Anthropic Messages are allowlisted; arbitrary paths and providers are rejected.
- A random-port explicit HTTP/HTTPS proxy protected by the adapter capability. Absolute-form HTTP and `CONNECT` are supported; non-target TLS is blind-tunnelled, while exact supported provider hosts can use opt-in local-CA TLS termination with HTTP/1.1 or HTTP/2.

```text
coding client -> loopback gateway or explicit proxy -> fixed provider upstream
                       |
                       v
 signed policy -> redaction -> OTel GenAI canonical trace -> local AES-GCM
                       |                              |
                       |                              v
                       |                       seller-owned S3
                       v
              Ed25519 safe manifest -> Traice control plane

seller request -> local dataset root -> signed agreement
                       |
                       v
 local decrypt/re-encrypt -> short seller URL -> X25519 buyer capability
                                                  |
                                                  v
                                         opaque Traice envelope
```

Provider forwarding is fail-open when local persistence fails, because a telemetry failure must not break the configured coding client. Persistence is fail-closed: unknown policy, parser, redaction, storage, or signing state creates no trace object or manifest.

The daemon runs a seller-storage conformance probe and a synthetic redaction/canonicalisation dry run before capture becomes enabled. Drizzle ORM over Bun's native SQLite driver records trace lifecycle, durable multipart uploads, a safe-manifest outbox, signed deletion/tombstone work, bounded content-free events, and temporary delivery objects. The native handle is limited to opening the database and setting WAL/foreign-key pragmas; Drizzle owns migrations, typed product reads and writes, and transactions. Checked-in migrations are embedded into the compiled daemon during its build, and the idempotent initial migration baselines databases created before Drizzle without discarding their state. Startup reconciles pending manifests and multipart completion, then deletes expired delivery objects; a one-minute cleanup loop retries storage failures without logging object locations.

The Tauri shell generates a private local CA and exact-host leaf certificates, stores private material in the OS credential vault, and passes only the leaf material to the program it runs, which hands it to the recorder through the one-use bootstrap. Installing or removing CA trust is an explicit current-user action. The ordinary client never changes system proxy settings or installs a native redirector.

Dataset preparation selects exact locally committed canonical hashes, computes the deterministic dataset root, and signs it. Delivery decrypts only on the seller machine, re-encrypts the selected traces under a per-delivery key, uploads temporary ciphertext, issues 15-minute read capabilities, wraps the capability to the buyer's X25519 key, and submits only the opaque envelope and safe header to Traice.
