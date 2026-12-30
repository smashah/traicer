# ADR 0001: Tauri shell supervises a Bun sidecar

Status: accepted. Changed in December 2026: the sidecar also serves the interface, and
asks the shell for secrets through its own standard input and output.

The Tauri process owns native lifecycle, keychain, updater, and OS integration;
the Bun process owns capture, policy, persistence, storage, and marketplace-safe
egress. Secrets pass between the shell and the sidecar only through the pipes that
join them, and to the recorder once through its stdin. They are never placed in
arguments, environment variables or files. This
separation keeps the webview and native updater out of the raw capture pipeline
while allowing the TypeScript daemon to be tested and compiled independently.
