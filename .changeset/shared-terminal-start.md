---
"@waffle-os/runtime": patch
---

`RemoteTerminal.output` now yields `TerminalFrame` objects. Apply each frame's grid, then write its bytes. A new or lagging view can restore the leader's emulator state when `shareTerminal` supplies a `checkpoint` and `joinWorkspace` names a matching `terminalFormat`. Otherwise `isCut` marks a fresh screen with recent output. After applying a frame with `isCurrent`, the view has all output and resizes through the leader’s reply. The leader receives effective resizes through `local.onSize`.

Keep the grant until `shared.settled` resolves. Readers can drain final output after a normal end. Removing or changing the grant fails the stream with `EACCES`, and losing the leader fails it with `EPIPE`.
