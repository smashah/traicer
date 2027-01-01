# Changelog



















## 0.9.3
<sub>2027-01-01</sub>

- [#57](https://github.com/smashah/traicer/pull/57) [`1c644ec`](https://github.com/smashah/traicer/commit/1c644ec89b376ea3f9f774747cdec63c6e998929)  *(patch)*
  Explain which part of R2 setup needs attention, show what’s happening while chats are saved and compare saved transcripts with their originals on this computer.

## 0.9.2
<sub>2027-01-01</sub>

- [#55](https://github.com/smashah/traicer/pull/55) [`50d9b17`](https://github.com/smashah/traicer/commit/50d9b17a2ed8875bd2e571201c02cbc5ec473568)  *(patch)*
  Return to Traicer after connecting an R2 bucket on Traice Market. The CLI keeps setup in the same browser tab and the desktop app brings its window forward. Traicer now explains when temporary access failed before it could check the bucket.

## 0.9.1
<sub>2026-12-31</sub>

- [#53](https://github.com/smashah/traicer/pull/53) [`4b44fab`](https://github.com/smashah/traicer/commit/4b44fabada931e10fa677fd88df16eaf36af5e95)  *(patch)*
  Sign in to Traice Market in the same browser tab and return to your earnings estimate with your price and selected chats intact. Traicer confirms when you're connected and explains why Varlock may ask for Touch ID on a Mac. The desktop app still opens your browser to sign in.

## 0.9.0
<sub>2026-12-31</sub>

- [#51](https://github.com/smashah/traicer/pull/51) [`8effc66`](https://github.com/smashah/traicer/commit/8effc6620dd2a2e15ee70a6bfde23f43562d61d6)  *(minor)*
  Review flagged chats while Traicer checks your selection. The review shows the most common details removed, with the full breakdown one click away.

  Before choosing storage, see what one sale could pay before fees and tax. Change the example price to explore different amounts. The calculation runs on your computer and only counts checked chats you selected.

  Sign in or create a Traice Market account from the earnings step. Where Cloudflare sign-in is available, you can choose or create a private R2 bucket on Market. Market keeps the encrypted connection and gives this computer temporary access. You can also enter your own storage key locally. You still decide when to save.

## 0.8.0
<sub>2026-12-30</sub>

- [#48](https://github.com/smashah/traicer/pull/48) [`38ac160`](https://github.com/smashah/traicer/commit/38ac16086b3c51538400315d8bba450dc9e98f94)  *(minor)*
  Traicer now has an app. Run `traicer` with nothing after it, or open the desktop app: both show the same thing. It finds the AI chats already on your computer from Claude Code, Codex and OpenCode, shows what it takes out of each one before and after, and saves the ones you pick to your own storage. Finding and checking need no account and no storage. Nothing is chosen for you, and you can leave out every project that belongs to an employer or a client.

  - **ChatGPT and Claude chats** come in through the file those services send you when you ask for a copy of your data. Traicer can't read them any other way.
  - **Imported chats are never described as recorded live.** Your tool's history could have been edited, so they're marked as imported in the trace, in your lists and on Traice. Buyers only get them if they agreed to accept them.
  - **Signing in needs no code to copy.** Press the button, sign in on Traice in your browser, and the computer is connected. The code in the terminal still works for `traicer setup`.
  - **Chats aren't saved twice.** One you recorded live, or already saved, isn't offered again.

  The desktop app now runs on this same app instead of its old settings window. It keeps the settings, keys and saved traces from earlier versions. Closing its window leaves it recording; choose Quit in its menu to stop it.

  This also fixes a fault in how private details were removed. After some of the markers Traicer leaves, it also wrote a number that was never in the original text. No private detail got through because of it. Traces that are already saved don't change.

## 0.7.0
<sub>2026-12-30</sub>

- [#46](https://github.com/smashah/traicer/pull/46) [`c2336aa`](https://github.com/smashah/traicer/commit/c2336aa90d419d47f0d15c2bddda015c40f2599f)  *(minor)*
  `traicer setup` sets up everything with one command, and your AI agent can run it for you. It opens a page on your own computer for your storage key, checks that the key works, asks you to approve the computer on Traice, sends your recording rules, does a test run and starts recording in the background. Your key is encrypted before it's saved and never appears in the terminal, so an agent running setup doesn't see it. Run setup again at any time: it carries on from the last finished step.

  Add `--no-account` to record without a Traice account, `--create-bucket <name>` to make a Cloudflare R2 bucket with your own `wrangler` sign-in, and `--reconnect` to connect a computer again.

  This also fixes connecting the command-line version to an account. Before this, it never registered the computer or its recording rules, so Traice refused its storage check, its test run and its trace summaries. If you already use an access key with it, run `traicer setup --reconnect` once. Summaries that were waiting on your computer are then sent.

## 0.6.0
<sub>2026-12-28</sub>

- [#43](https://github.com/smashah/traicer/pull/43) [`c30a727`](https://github.com/smashah/traicer/commit/c30a727e7715aa1e988708ac2c208becfa3dd4c2)  *(minor)*
  Traicer now records Codex when you're signed in with ChatGPT. Before this, only an OpenAI API key could work, and Codex spent about ten seconds retrying before its first call. Codex tool calls, tool results, developer instructions and tool lists are now saved as what they are, instead of as messages you typed.

  `traicer run` ends by saying how many calls it recorded, and `traicer status` shows what went wrong when a call isn't recorded instead of always reporting healthy.

  Secret removal now covers GitHub, GitLab, Slack, Stripe, Google, SendGrid, npm, PyPI and Hugging Face tokens, bearer credentials, passwords in URLs, `.env` lines, and secrets inside JSON text. It also masks the user name in home-folder paths and drops the install, thread and repository identifiers Codex sends. Traces you recorded earlier are not changed, so check them before you sell them.

  Your instruction files (`AGENTS.md`, `CLAUDE.md`), your agent's saved notes and your skill list are now cut out of every trace. Traicer keeps them separately in your own bucket and sends them only to a buyer who asked for them in terms you signed. Run `traicer privacy --agent-instructions never` to stop keeping them. Codex's background calls that summarise your past sessions are no longer recorded.

  A trace's tool-call count now covers only the calls made in that response, not the whole conversation so far.

## 0.5.0
<sub>2026-10-25</sub>

- [#37](https://github.com/smashah/traicer/pull/37) [`282d616`](https://github.com/smashah/traicer/commit/282d616b81f5fd7912766b0ce7ddc1e901308b29)  *(minor)*
  Read your captured sessions in `traicer explore` instead of scrolling raw JSON. Each trace opens as a conversation: turns in order by role, tool calls shown as calls with their arguments and matching results, model reasoning separated from final output, and token usage and finish reason per turn. The metadata tab summarises a session at a glance — turn count, tool-call volume and tokens — so it is easier to spot which sessions are substantial enough to be worth listing. Long sessions page instead of arriving as one wall of text, and the complete JSON stays one keypress away.
- [#42](https://github.com/smashah/traicer/pull/42) [`2882071`](https://github.com/smashah/traicer/commit/2882071cb197644ebf4ee226411133dbe06d8fed)  *(minor)*
  Traicer now labels your captured sessions on your machine, so you can see which sessions are worth listing. Each trace and session gets labels for what the agent's steps did, whether a failing test started passing after a code change, how the finished work was checked, whether the agent claimed tests passed when they didn't, and whether an edit skipped a test or silenced a check. The metadata tab in `traicer explore` shows them. Labels hold enum values and counts only, never prompts, code, file names or commands. For richer labels, such as task type and whether your reply accepted or corrected the agent, set `TRAICER_CLASSIFIER_URL` to a `/v1/systemone` classifier running on the same machine (Von, Kev, Rizzo Flow or laya-serve). Traicer refuses classifier addresses that aren't on this machine. Published inventory segments can now include `language`, `task`, `domain`, `outcome` and `signals` filters, and a value is only included when at least three sessions and ten committed traces in the segment carry it.

## 0.4.0
<sub>2026-08-05</sub>

- [#33](https://github.com/smashah/traicer/pull/33) [`f155a43`](https://github.com/smashah/traicer/commit/f155a432010db73b771183e6157cfee8dcb35486)  *(minor)* - Adopt the pinned OpenTelemetry GenAI canonical trace and manifest formats.

## 0.3.2
<sub>2026-07-18</sub>

- [#28](https://github.com/smashah/traicer/pull/28) [`824d96b`](https://github.com/smashah/traicer/commit/824d96b2a4eb0f5e4aaf4fec7f86c0717ed995f5)  *(patch)*
  Linked the duplicated acceptance-evidence claims in the CLI readme and user guides to the canonical compatibility table so tested client and provider combinations are documented in one place, and added a repository layout section to the documentation index.

## 0.3.1
<sub>2026-07-17</sub>

- [#25](https://github.com/smashah/traicer/pull/25) [`2c956ae`](https://github.com/smashah/traicer/commit/2c956aefa5f56edd16a6e7e74f069fdd2d112bad)  *(patch)* - Allow cached owner trace reads without requiring object-store credentials

## 0.3.0
<sub>2026-07-17</sub>

- [#22](https://github.com/smashah/traicer/pull/22) [`a8e3df2`](https://github.com/smashah/traicer/commit/a8e3df2e05e6edbff81088aae3367bc35d3f636b)  *(minor)* - Add local-first owner trace access, Traices Explorer, and service lifecycle commands

## 0.2.5
<sub>2026-07-17</sub>

- [`c00b1c4`](https://github.com/smashah/traicer/commit/c00b1c428f6c996d615ffde5c596205de85de70d)  *(patch)*
  Made Cloudflare R2 initialization deterministic with Alchemy beta.63, added a safe `traicer reset` command, fixed daemon restarts after SQLite migrations, and allowed encrypted capture to continue with manifests pending when no Traice Market account is configured.

## 0.2.4
<sub>2026-07-17</sub>

- [`8213bd0`](https://github.com/smashah/traicer/commit/8213bd081a6beee607a2d1955a6bc7d38ebbe09a)  *(patch)*
  Retry Cloudflare storage deployment while a newly bootstrapped Alchemy state store finishes propagating, preventing transient first-run 500 responses from aborting `traicer init`.

## 0.2.3
<sub>2026-07-17</sub>

- [`609c814`](https://github.com/smashah/traicer/commit/609c814b405cefa14dac552c326edb030910a403)  *(patch)*
  Made `traicer init` resumable after a managed storage deployment fails, while preserving existing configuration and encrypted device secrets.

## 0.2.2
<sub>2026-07-17</sub>

- [`b539612`](https://github.com/smashah/traicer/commit/b539612ba58f8ce167459d5833d836e54708e9a6)  *(patch)*
  Fixed generated Alchemy storage projects failing to start with Effect beta.98 by pinning the compatible Alchemy beta.62 release.

## 0.2.1
<sub>2026-07-16</sub>

- [`af29c13`](https://github.com/smashah/traicer/commit/af29c13bfb6654f5734b4f810b70f27f42da2c45)  *(patch)*
  Fixed Cloudflare account discovery when an older Wrangler installation shadows an authenticated JSON-capable Wrangler later on PATH.

## 0.2.0
<sub>2026-07-16</sub>

- [`86cdf06`](https://github.com/smashah/traicer/commit/86cdf06aa6f093ca8332dedeb66cb7ff61663164)  *(minor)*
  Added privacy-preserving project scopes and supervised Claude Code, Codex, and OpenCode launch settings over shared seller storage.

## 0.1.0
<sub>2026-07-14</sub>

- [`a3d5cb2`](https://github.com/smashah/traicer/commit/a3d5cb2caa77bf22f5509a9c8095e33a59a35df3)  *(minor)*
  Ship the seller-operated Traicer CLI with guided Varlock secret setup and optional Alchemy v2 provisioning for Cloudflare R2, AWS S3, or an existing S3-compatible service. Capture now accepts only successful provider responses and removes stale upstream compression metadata after Bun decodes response bodies.
