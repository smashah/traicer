# Threat model

The main protected assets are raw provider traffic, seller code and prompts,
provider credentials, storage credentials, encryption and signing keys, control
capabilities, local configuration, and the accuracy of marketplace-safe
commitments.

The first release assumes one local desktop user and treats browser origins,
LAN peers, arbitrary client input, provider responses, object-store responses,
marketplace responses, configuration files, and diagnostics requests as
untrusted. Local malware with the user's full privileges and a compromised OS
are not covered by the version-one security guarantees.

Required controls include loopback-only listeners, random scoped capabilities,
constant-time token comparison, fixed upstreams, exact method/path allowlists,
bounded parsing, mandatory secret stripping, typed redaction state transitions,
authenticated encryption, encrypted spool limits, content-free telemetry,
signed atomic updates, reversible client configuration, and seller approval
before any delivery capability is created.

The app that finds past chats adds these. Chat text, tool history and export files
are hostile input: they are shown as text, read with size limits, and never
written to. Links and paths outside a tool's own folder are refused, and ZIP
exports are checked for paths that climb out and for contents far larger than the
file. The app's server checks `Host`, `Origin` and a per-window secret, so another
website or another user can't read a preview. A sign-in code that arrives in a link
nobody asked for is ignored. An added export is stored encrypted with a key that
exists only in memory.

An imported chat proves less than a live recording, because the person could have
edited the file first. That is why it carries its own provenance to the buyer, and
why buyers have to opt in.

Security claims remain unverified until the corresponding fixture, packet
capture, clean-machine, crash-recovery, and external-review gates pass.
