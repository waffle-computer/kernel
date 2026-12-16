---
"@waffle-os/runtime": patch
---

An OPFS workspace now waits out a previous owner's open file handles for up to `workspaceOwnership.handoffTimeoutMs` (default 20 seconds) per file, replacing the fixed three-second and one-second windows. Aborting `workspaceOwnership.signal`, disposing the runtime or closing the volume ends the wait at once. On WebKit, a one-time probe confirms that `InvalidStateError` means contention before it is waited out; elsewhere that error fails at once with `EIO`. Startup now reports the `lock-waiting`, `lock-acquired`, `storage-handoff` and `storage-ready` stages, and a wait that runs out after startup fails with `EIO`.
