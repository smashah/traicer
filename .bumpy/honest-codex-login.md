---
"@traice-market/traicer": minor
---

Traicer now records Codex when you're signed in with ChatGPT. Before this, only an OpenAI API key could work, and Codex spent about ten seconds retrying before its first call. Codex tool calls, tool results, developer instructions and tool lists are now saved as what they are, instead of as messages you typed.

`traicer run` ends by saying how many calls it recorded, and `traicer status` shows what went wrong when a call isn't recorded instead of always reporting healthy.

Secret removal now covers GitHub, GitLab, Slack, Stripe, Google, SendGrid, npm, PyPI and Hugging Face tokens, bearer credentials, passwords in URLs, `.env` lines, and secrets inside JSON text. It also masks the user name in home-folder paths and drops the install, thread and repository identifiers Codex sends. Traces you recorded earlier are not changed, so check them before you sell them.

Your instruction files (`AGENTS.md`, `CLAUDE.md`), your agent's saved notes and your skill list are now cut out of every trace. Traicer keeps them separately in your own bucket and sends them only to a buyer who asked for them in terms you signed. Run `traicer privacy --agent-instructions never` to stop keeping them. Codex's background calls that summarise your past sessions are no longer recorded.

A trace's tool-call count now covers only the calls made in that response, not the whole conversation so far.
