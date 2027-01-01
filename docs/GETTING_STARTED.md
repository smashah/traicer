# Getting started

This guide takes a seller from a clean machine to a first eligible capture. Traicer is currently an operator preview, so begin with a test provider account, a dedicated storage bucket, and non-sensitive work.

## Before you install

You need:

- A Traice Market seller account and device-scoped marketplace credential when you want immediate marketplace reconciliation. The CLI can capture to seller storage without an account and retain manifests locally.
- Provider credentials for Anthropic or OpenAI. They continue to authenticate directly with the provider; Traicer does not replace them.
- A dedicated Cloudflare R2, AWS S3, or S3-compatible bucket with the permissions listed in [Storage](STORAGE.md).
- Bun 1.3 or newer when using the CLI. The desktop app bundles its daemon.

## Choose the desktop app or CLI

Both open the same app, which finds the AI chats already on your computer and walks you through checking and saving them. The desktop version keeps secrets in the operating-system credential vault and needs nothing else installed.

Use the CLI for recording with `traicer run`, file-based configuration, automated initialization, Alchemy storage scaffolding, or command-driven service discovery.

## Desktop path

1. Download the package for your operating system from the [latest GitHub release](https://github.com/smashah/traicer/releases/latest). Use the Apple Silicon DMG for M-series Macs, the Intel DMG for Intel Macs, the setup EXE or MSI for Windows, and the DEB for Debian or Ubuntu.
2. Compare the package SHA-256 digest with the matching checksum file on the release. The installers are previews and may trigger Gatekeeper or SmartScreen because production OS signing and Apple notarisation are not configured yet.
3. Open Traicer and press **Find my chats**. It looks through the history that Claude Code, Codex and OpenCode keep on this computer. Nothing is sent anywhere.
4. Choose what you might sell. Leave out any project that belongs to an employer or a client.
5. Check the chats before and after. Traicer marks the ones to read first. Add any names or words it should also take out.
6. On **Potential earnings**, sign in to Traice Market to connect Cloudflare or choose manual setup. Traicer writes, reads and deletes a small file to check access to your bucket.
7. Confirm that you’re allowed to sell the work, then save. Traicer redacts and encrypts each chat on this computer before uploading it.
8. Choose **View saved chats** to open a saved transcript, even while others are uploading. Keep the original on this computer if you want to compare it with the redacted copy later.

## CLI path

`bunx @traice-market/traicer` opens the same app in your browser. The steps below are for recording new sessions from a terminal.

The quickest way is `bunx @traice-market/traicer setup`, which does everything below in one go. See the [CLI reference](CLI.md#traicer-setup). To do each part yourself:

```sh
bunx @traice-market/traicer init \
  --storage cloudflare-r2
```

Initialization is AI-provider agnostic: the generated configuration includes both Anthropic and OpenAI capture adapters over the same seller-owned storage. The client launched with `traicer run`, or the API path used with a revealed gateway URL, selects the adapter at runtime; your coding client keeps using its existing provider credentials.

If Wrangler is installed and authenticated, Traicer tries to list the public Cloudflare accounts returned by `wrangler whoami --json`. Choose the account ID to write into the R2 endpoint and generated Alchemy stack. If Wrangler is unavailable, enter the public account ID manually or pass it with `--account-id`. Alchemy authenticates independently when you deploy.

Edit `~/.config/traicer/.env.local` and fill the storage credential fields. Leave the marketplace credential empty; `traicer setup` fills it in when you connect an account. Leave generated `varlock(...)` references unchanged, then run:

```sh
bunx @traice-market/traicer secrets
bunx @traice-market/traicer start --detach
bunx @traice-market/traicer status
```

`status` confirms that the daemon is running and the storage checks passed. From the repository you want to capture, link the project once and launch a supported client through a temporary scoped route:

```sh
bunx @traice-market/traicer project link
bunx @traice-market/traicer run -- claude
```

After the client completes a successful supported request, verify the capture without revealing its contents:

```sh
bunx @traice-market/traicer traces list
bunx @traice-market/traicer explore
```

The trace should appear in both the list and the explorer. Substitute `codex` or `opencode` for `claude` when that is the client you use. Run `traicer urls --reveal` only when you need to configure a client manually; it prints a capability-bearing URL.

## Confirm what stays where

A valid first capture should produce ciphertext in the seller bucket, a safe local trace summary, and a signed content-free manifest. When a marketplace account is connected, Traicer submits that manifest for reconciliation; otherwise, it retains the manifest in the durable local outbox. Neither path should place a raw prompt, response, provider key, bucket credential, private object key, or presigned URL in marketplace traffic, diagnostics, or logs.

If startup or capture fails, keep the provider workflow separate from the investigation and use [Troubleshooting](TROUBLESHOOTING.md). Never paste raw traces or credentials into a public issue.
