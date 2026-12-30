---
"@traice-market/traicer": minor
"@traice/desktop": minor
---

Traicer now has an app. Run `traicer` with nothing after it, or open the desktop app: both show the same thing. It finds the AI chats already on your computer from Claude Code, Codex and OpenCode, shows what it takes out of each one before and after, and saves the ones you pick to your own storage. Finding and checking need no account and no storage. Nothing is chosen for you, and you can leave out every project that belongs to an employer or a client.

- **ChatGPT and Claude chats** come in through the file those services send you when you ask for a copy of your data. Traicer can't read them any other way.
- **Imported chats are never described as recorded live.** Your tool's history could have been edited, so they're marked as imported in the trace, in your lists and on Traice. Buyers only get them if they agreed to accept them.
- **Signing in needs no code to copy.** Press the button, sign in on Traice in your browser, and the computer is connected. The code in the terminal still works for `traicer setup`.
- **Chats aren't saved twice.** One you recorded live, or already saved, isn't offered again.

The desktop app now runs on this same app instead of its old settings window. It keeps the settings, keys and saved traces from earlier versions. Closing its window leaves it recording; choose Quit in its menu to stop it.

This also fixes a fault in how private details were removed. After some of the markers Traicer leaves, it also wrote a number that was never in the original text. No private detail got through because of it. Traces that are already saved don't change.
