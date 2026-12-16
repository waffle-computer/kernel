---
"@waffle-os/runtime": patch
---

Followers of a workspace now see and type into the leader's terminals. `shareTerminal(terminal, { scrollbackBytes, title })` from `@waffle-os/runtime/workspaces` shares a terminal: the leader's UI attaches to its `local` end, and `lease.serve(grants)` and `lease.publish(state)` serve followers, whose `presence.view` lists `RemoteTerminal`s and reports changes to `onTerminalsChange`. Views get each terminal's recent scrollback, then live output within a 64 KiB window, and a follower that falls behind gets one reset instead of holding the leader up. Input is bounded to 16 KiB unacknowledged, attaching never resizes the terminal, and the last view to type decides its size. `createViewPort` takes `{ terminal, writable }` grants of shared terminals, and its views stay open until the runtime ends. `RuntimeViewGrants.terminals` replaces the old `TerminalCapability` markers, and `TerminalCapability` and `TerminalView` are removed.
