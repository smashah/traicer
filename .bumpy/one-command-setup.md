---
"@traice-market/traicer": minor
---

`traicer setup` sets up everything with one command, and your AI agent can run it for you. It opens a page on your own computer for your storage key, checks that the key works, asks you to approve the computer on Traice, sends your recording rules, does a test run and starts recording in the background. Your key is encrypted before it's saved and never appears in the terminal, so an agent running setup doesn't see it. Run setup again at any time: it carries on from the last finished step.

Add `--no-account` to record without a Traice account, `--create-bucket <name>` to make a Cloudflare R2 bucket with your own `wrangler` sign-in, and `--reconnect` to connect a computer again.

This also fixes connecting the command-line version to an account. Before this, it never registered the computer or its recording rules, so Traice refused its storage check, its test run and its trace summaries. If you already use an access key with it, run `traicer setup --reconnect` once. Summaries that were waiting on your computer are then sent.
