# Traicer

<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Traicer redacts and encrypts selected AI coding calls locally, then stores the protected trace in infrastructure controlled by the developer">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@traice-market/traicer"><img src="https://img.shields.io/npm/v/@traice-market/traicer?style=flat-square&color=22D3EE&labelColor=0F172A" alt="npm package version"></a>
  <a href="https://github.com/smashah/traicer/releases/latest"><img src="https://img.shields.io/github/v/release/smashah/traicer?display_name=tag&style=flat-square&color=6366F1&labelColor=0F172A" alt="latest GitHub release"></a>
  <a href="./docs/THREAT_MODEL.md"><img src="https://img.shields.io/badge/security-threat%20model-0F172A?style=flat-square" alt="read the Traicer threat model"></a>
</p>

Traicer is for developers who want to offer selected AI coding conversations for potential sale through [Traice Market](https://traice.market) without giving the platform a copy of their working history. You are the seller and your storage remains the source of truth. Traicer runs on your machine, saves only the past chats you pick and the provider calls you deliberately route through it, removes known secrets, encrypts accepted traces, and writes the ciphertext to S3-compatible storage you control.

**Traice Market is a work in progress, and account access is not generally available yet.** Traicer remains useful before it opens: encrypted trace objects stay in your bucket, while signed safe metadata waits in the durable local outbox. When you connect an account later and restart Traicer, it submits that pending metadata idempotently, allowing those existing traces to enter marketplace workflows without uploading their raw contents. To discuss the project or hear when access opens, [join the Traice Discord](https://discord.gg/4QJ7E4nTT).

A **trace** is the redacted request body and successful response body from one supported Anthropic or OpenAI call, together with its provider, model, client, timestamp, token usage, response status, and redaction report. If the client sent system instructions, code, repository context, tool definitions, tool calls, or tool results inside that provider payload, those values can be present after redaction. An imported chat is one trace holding the whole conversation. Traicer reads the history folders of the tools it supports when you ask it to look for chats, and changes nothing in them. It does not crawl your repository, watch processes, or record unrelated network traffic.

> [!WARNING]
> Traicer is an operator preview, not a general-purpose data-loss-prevention system. Its built-in detectors cannot guarantee that every sensitive value will be found. Begin with non-sensitive work, verify [release checksums](https://github.com/smashah/traicer/releases/latest), and review the [preview limits](#compatibility-and-preview-limits) before using it with production repositories.

## Open the app

```sh
bunx @traice-market/traicer
```

This opens Traicer in your browser, served from your own computer. The desktop app shows the same thing in a window of its own.

It finds the chats that Claude Code, Codex and OpenCode have already saved on this computer. You choose projects or single chats, see each one before and after private details are taken out, and save the ones you pick to your own storage. Looking and checking need no account and no storage. **Potential earnings** shows one example sale before fees and tax, using the tokens in checked chats and a price you can change. You and a buyer agree on the actual price. Nothing is chosen for you, and a project you leave out can't be chosen by accident.

ChatGPT and Claude, on the web or in their desktop apps, don't keep readable chats on your computer. Ask them for a copy of your data, then add the file they send you.

An imported chat is always marked as imported. Your coding tool saved it before Traicer was there, so it could have been edited, and a buyer only gets it after agreeing to accept imported chats. Sessions you record live are kept apart from them.

## See it working

This is the current CLI output shape with synthetic identifiers and no trace contents. It shows a healthy local capture service running without a Traice Market account, then the safe local inventory created by two successful provider calls.

```text
$ traicer status
Daemon: running (pid 48120)
Capture: healthy
Storage database: ready
Seller storage: ready
Gateway: ready at http://127.0.0.1:<random-port>
Marketplace: account not connected
Manifests: 0 reconciled, 2 pending

$ traicer traces list --limit 2
TRACE ID                              STATE             PROVIDER    CLIENT          CAPTURED
11111111-1111-4111-8111-111111111111  manifest_pending  anthropic   claude-code     2026-07-18T09:42:11.000Z
22222222-2222-4222-8222-222222222222  manifest_pending  openai      codex           2026-07-18T09:39:04.000Z
```

`traces list` exposes bounded lifecycle metadata only. Use `traicer explore` when you deliberately want to download, verify, decrypt, and inspect one of the underlying traces.

## What stays where

| Location | Data kept there |
| --- | --- |
| **Your machine** | Your past chats, read where your tools keep them; provider traffic you routed through Traicer; secret stripping, redaction, canonicalisation, encryption, signing keys, and the local inventory database |
| **Your S3-compatible bucket** | AES-256-GCM encrypted trace objects and temporary encrypted delivery objects |
| **Traice Market, when connected** | Signed safe metadata: whether it was recorded live or imported, provider, model, client, hour-rounded capture time, token and tool-call counts, encrypted size, redaction counts, hashes and opaque commitments, pipeline versions, and storage-integrity status |

Your prompts, responses, provider keys, decryption keys and any manually entered storage keys stay private. When you [connect R2 through Cloudflare](docs/STORAGE.md#connect-r2-through-cloudflare), Market also stores the bucket name and encrypted credentials. Traicer uses temporary access to upload directly to that bucket. “Content-free inventory” means that the marketplace receives the metadata listed above, not that it receives no metadata. Those fields are designed to support compatibility and size checks before any seller-approved content delivery.

## From capture to an optional sale

1. **Route one supported call.** Your coding client sends a request through Traicer's loopback gateway or explicit proxy. Traicer accepts only configured providers, methods, and paths.
2. **Protect it locally.** The provider credential is forwarded to the fixed HTTPS provider, but transport credentials are removed before a capture record is constructed. The accepted request and successful response bodies then pass through redaction and canonicalisation.
3. **Commit ciphertext to your storage.** Traicer encrypts the canonical trace locally and reports capture success only after seller storage returns matching metadata and bytes.
4. **Queue safe metadata.** Traicer signs the content-free inventory record. Without a Traice Market account it stays in the durable local outbox. After you add an account credential and restart Traicer, startup reconciliation submits pending records idempotently.
5. **Approve any commercial action.** Capture alone does not create a dataset, accept a sale, or prepare delivery. A seller-approved delivery decrypts only the selected traces on your machine, re-encrypts them for that delivery, and creates a short-lived buyer capability.

Reconciliation makes existing local-first captures available to later marketplace workflows; it does not upload the trace body, list a dataset, approve a sale, or promise a buyer. Keep the bucket objects and local Traicer configuration, including its encrypted key material, because Traicer needs them for any later seller-approved delivery.

To connect an account later, run `bunx @traice-market/traicer setup`. It keeps your storage key, asks you to approve the computer in your browser, and restarts Traicer. The pending safe metadata is sent on that start.

## Make the first capture

You need an Anthropic or OpenAI credential and a dedicated Cloudflare R2, AWS S3, or compatible S3 bucket. A Traice Market account is optional at capture time. The desktop app bundles the local service; the CLI requires Bun 1.3 or newer, and managed Cloudflare/AWS deployment shells out to `pnpm`, which must already be installed.

CLI initialization is AI-provider agnostic: one storage configuration includes both Anthropic and OpenAI capture routes. The client launched with `traicer run`, or the API path used with a revealed gateway URL, selects the route for each session.

### One command, or one prompt

```sh
bunx @traice-market/traicer setup
```

Setup opens a page on your own computer for the storage key, checks the key against your bucket, asks you to approve the computer on Traice, and starts recording. Add `--no-account` to record without a Traice account. It's safe to run again: it carries on from the last finished step.

Your AI agent can run it for you. Copy this to it:

```text
Set up Traice on this computer so it can record my coding sessions. Read https://traice.market/setup.md and follow it. Ask me when you need me, and never ask me to paste a key or password into this chat.
```

The agent never sees the storage key. Afterwards, link a project and start your agent through Traicer, as in step 4 below.

### Complete Cloudflare R2 + CLI path

Use this path when you want Alchemy to manage the bucket.

This path creates the bucket and reaches a verifiable first trace. Wrangler account discovery and Alchemy deployment authentication are separate: Traicer reads only public account metadata from Wrangler, while Alchemy handles its own browser-based deployment login.

1. Install and authenticate Wrangler, then initialise Traicer and explicitly deploy the generated R2 stack:

   ```sh
   wrangler login
   bunx @traice-market/traicer init --storage cloudflare-r2 --deploy
   ```

2. After deployment succeeds, create a Cloudflare R2 S3 API token with object read/write access restricted to the generated bucket. `init` does not create or reuse this credential. Put its access-key ID and secret into `~/.config/traicer/.env.local`; leave the generated `varlock(...)` references unchanged.

3. Encrypt the external credentials, start the service in the background, and confirm that its storage probe passes:

   ```sh
   bunx @traice-market/traicer secrets
   bunx @traice-market/traicer start --detach
   bunx @traice-market/traicer status
   ```

4. Inside the repository you want to associate with the session, link it once and launch Claude through a temporary scoped route:

   ```sh
   bunx @traice-market/traicer project link
   bunx @traice-market/traicer run -- claude
   ```

5. Send a successful Claude request, exit the session, then verify the safe local row and inspect it deliberately:

   ```sh
   bunx @traice-market/traicer traces list
   bunx @traice-market/traicer explore
   ```

For AWS or an existing compatible service, use the matching command in [Storage](docs/STORAGE.md). `init` never overwrites an existing configuration, and cloud deployment occurs only with `--deploy` or explicit interactive approval.

### Desktop app

Download the DMG, Windows EXE/MSI, or Linux DEB from the [latest release](https://github.com/smashah/traicer/releases/latest) and verify its checksum. It opens on the same app described above, and keeps its secrets in your computer's own password store. See [Desktop app](docs/DESKTOP.md).

## What redaction does today

The current `strict-default` pipeline removes transport headers such as `authorization`, `cookie`, `x-api-key`, proxy authorization, OpenAI organisation/project headers, and any header name that looks like a key, credential, password, secret, session, or token. Those headers are not part of the canonical trace schema.

Within request and response bodies, it replaces sensitive field names and recognises these built-in string patterns:

- private keys and JSON Web Tokens;
- OpenAI, Anthropic, AWS, Google, Stripe, SendGrid and Hugging Face keys;
- GitHub, GitLab, Slack, npm and PyPI tokens;
- bearer credentials, database connection URLs, and passwords inside any other URL;
- quoted values and `.env` lines whose name ends in a word such as `password`, `secret`, `token` or `api_key`;
- email addresses;
- the user name in home-folder paths;
- in imported chats, words you add yourself, in any letter case.

It also removes the install, thread and repository identifiers that Codex attaches to each request.

### Your agent instructions stay out of the trace

Agents send your instruction files (`AGENTS.md`, `CLAUDE.md`), their saved notes about you and your list of installed skills with every request. Traicer cuts that text out of the trace and leaves a marker in its place. What happens to the text is your choice:

| Setting | What Traicer does |
| --- | --- |
| `on-request` (default) | Encrypts the text separately in your bucket. A buyer gets it only when their request asked for it and you signed those terms. |
| `never` | Discards the text. Buyers can't get it. |

Change it with `traicer privacy --agent-instructions never`, then restart Traicer. Earlier traces don't change.

Traicer recognises the forms that Codex, Claude Code and OpenCode use today. Only Codex has been checked with real sessions. If the agent opens such a file itself, or quotes it, that text is part of the session and stays in the trace, so check with `traicer explore`.

Codex also makes calls of its own to summarise your past sessions. Traicer forwards them and never records them.

The redaction report records only detector categories and replacement counts. Detection is necessarily incomplete, so route only work you are willing to inspect and use `traicer explore` before committing any dataset.

## Inspect and export your traces

Owner access reads the local inventory while the daemon and traice.market are offline. A reveal accepts only a known local trace ID, ciphertext hash, or exact object key already recorded under the configured prefix; it cannot browse arbitrary bucket keys.

```sh
# Safe metadata only
bunx @traice-market/traicer traces list

# Interactive TUI with lazy download/decrypt progress
bunx @traice-market/traicer explore

# Deliberate single-trace reveal
bunx @traice-market/traicer traces show <trace-id>

# Explicit export and plaintext-cache control
bunx @traice-market/traicer traces export <trace-id> --output ./trace.json
bunx @traice-market/traicer traces cache status
bunx @traice-market/traicer traces cache clear
```

Before returning plaintext, Traicer verifies the ciphertext hash, decrypts locally, verifies the canonical hash, and validates the trace schema. Inspected plaintext is gzip-compressed under the configuration directory, capped at 512 MiB by default, and removed after seven days. Terminal output, confirmed clipboard copies, the desktop/TUI detail pane, and exported files contain sensitive plaintext.

## Session labels

Traicer labels each captured session on your machine: what the agent's steps did, whether a failing test started passing after a code change, how the work was checked, and whether an edit skipped a test or silenced a check. Rules produce these labels with no setup. For judgement calls, such as whether your reply accepted or corrected the agent, you can point `TRAICER_CLASSIFIER_URL` at a `/v1/systemone` classifier running on the same machine. The labels appear on the metadata tab in `traicer explore`. Inventory sent to Traice Market only gets label filters that at least three sessions share. See [Session labels](docs/SESSION_LABELS.md).

## Capture and compatibility

Traicer does not change the system proxy or inject itself into coding tools. Fixed-gateway routes outside the allowlist are rejected; selected explicit-proxy traffic outside the capture set is forwarded without becoming a trace.

| Provider | Captured after a successful response | Forwarded without capture |
| --- | --- | --- |
| Anthropic | `POST /v1/messages` | Token counting and model lookup |
| OpenAI | `POST /v1/responses`, `POST /v1/chat/completions` | Embeddings and model lookup |

Provider forwarding is fail-open: if the provider responds but later persistence fails, the client still receives that response. Persistence is fail-closed: an unknown policy, parser, redaction, encryption, storage, or signing state creates no seller object or marketable inventory.

### Compatibility and preview limits

As of 18 July 2026, the repository documents this acceptance evidence:

| Surface | Current evidence |
| --- | --- |
| Claude Code 2.1.212 on macOS through Anthropic Messages | Manual end-to-end acceptance |
| OpenAI Responses and Chat Completions | Unit and synthetic gateway evidence |
| Codex CLI 0.180.0 on macOS, signed in with ChatGPT | One manual end-to-end session with a tool call, 28 December 2026 |
| Codex with an OpenAI API key | Unit and synthetic evidence; a local stand-in for the OpenAI API |
| OpenCode scoped launcher | Unit and synthetic launcher evidence |
| macOS desktop | Apple Silicon and Intel DMGs are published; not notarised or production-signed |
| Windows desktop | EXE/MSI installers are published; not production-signed |
| Debian/Ubuntu desktop | DEB package is published; clean-machine coverage remains a release gate |

The version-one threat model assumes one local desktop user. Traicer cannot protect traces from malware running with that user's privileges or from a compromised operating system. Security claims remain provisional until the corresponding packet-capture, clean-machine, crash-recovery, and external-review gates pass.

## Documentation and support

- [Getting started](docs/GETTING_STARTED.md) — the complete clean-machine walkthrough.
- [CLI reference](docs/CLI.md) — service commands, routing, trace access, and generated files.
- [Desktop app](docs/DESKTOP.md) — installation, updates, and what the desktop version adds.
- [Client configuration](docs/CLIENT_CONFIGURATION.md) — fixed gateway and explicit-proxy setup.
- [Storage](docs/STORAGE.md) — required permissions and storage-backend setup.
- [Architecture](docs/ARCHITECTURE.md), [threat model](docs/THREAT_MODEL.md), and [telemetry contract](docs/TELEMETRY.md) — the security design in detail.
- [Troubleshooting](docs/TROUBLESHOOTING.md) — startup, routing, storage, and capture failures.

Open reproducible, content-free bugs in [GitHub Issues](https://github.com/smashah/traicer/issues). Report vulnerabilities through [GitHub's private security advisory flow](https://github.com/smashah/traicer/security/advisories/new). Never include raw traces, prompts, source code, credentials, private keys, storage URLs, capability-bearing gateway URLs, or unredacted diagnostics in an issue.

## Licence status

Official packages and installers are published for operator-preview evaluation, but the source repository has no distribution licence. Source availability does not grant permission to redistribute the code, publish modified distributions, or describe Traicer as open source.
