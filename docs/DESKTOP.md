# Desktop app

The desktop app shows the same interface as the `traicer` command, in a window of its own. The native part adds a menu, the operating system's password store, opening at sign-in, trust for the local proxy certificate, and signed updates.

## Download the correct package

Use the [latest GitHub release](https://github.com/smashah/traicer/releases/latest):

| Platform | Package |
| --- | --- |
| Apple Silicon macOS | `aarch64-apple-darwin` DMG |
| Intel macOS | `x86_64-apple-darwin` DMG |
| Windows | Setup EXE for a normal install; MSI for managed installation |
| Debian or Ubuntu x64 | DEB package |

The `.app.tar.gz` files and `latest.json` are updater payloads, not first-install packages. `.sig` files are signature sidecars, checksum files verify downloads, and SBOM files describe bundled dependencies. GitHub also adds source ZIP and tar archives automatically; neither is a desktop installer.

The current installers are previews. macOS and Windows may show OS trust warnings because production code signing is not configured, and macOS packages are not notarised. Verify the checksum before opening a package.

## First run

Press **Find my chats**. The app walks through finding, choosing and checking past chats, then connecting storage, saving, and connecting a Traice account if you want one. Finding and checking need no storage and no account. [CLI reference](CLI.md#traicer-and-traicer-open) lists where Traicer looks and what it leaves out.

Settings and keys from version 0.7 and earlier are kept and used as they are.

## Record a new session

Open **Recording**, turn it on, choose your coding tool, then copy the command into a terminal in your project. The command works on this computer for a day, or until Traicer closes. It holds a capability, so treat it like a password: don't paste it into issues, screenshots or committed files. See [Client configuration](CLIENT_CONFIGURATION.md) for other ways to route a client.

## While it runs

- Closing the window leaves Traicer recording. Choose **Quit Traicer** in its menu to stop. A recording that is being saved is given time to finish.
- Pause and carry on recording from the menu or the Recording page.
- **Settings** has opening at sign-in, which starts without showing a window, updates, and the proxy certificate.
- If the app's own program crashes, it starts again, at most three times in five minutes.

## Local proxy certificate

Traicer makes a private certificate for the exact provider addresses it supports. Trusting it adds it to the current user's trust store. It doesn't change system proxy settings, and most people don't need it. Turn trust off in Settings before uninstalling. Clients with certificate pinning may refuse it; use the command on the Recording page instead.

## Local data

Secrets and settings live in the operating system's password store. The local database holds folder paths, dates, sizes and counts for the chats that were found, words you asked to have taken out, and the state of each saved trace. It holds no chat text.

Opening a saved trace downloads it from your storage and unlocks it. The unlocked copy is kept compressed for up to seven days, at most 512 MiB in all, and **Settings** clears it sooner. **Download** writes an unlocked file to your downloads folder, so delete it when you've finished with it.

Deleting a saved trace removes it from your storage, along with any instruction files kept beside it, and takes its summary off Traice. The chat in your tool's own history isn't touched.
