---
"@waffle-os/runtime": patch
---

`joinWorkspace(id, { start })` from `@waffle-os/runtime/workspaces` lets tabs share one workspace: the page whose runtime holds the workspace leads, other pages follow and start nothing, and when the leader closes, crashes or parks, the first visible follower boots the workspace from disk. Hidden pages never start a runtime, a starting page yields to a leader it hears, and a page waiting on a frozen tab's storage reports `suspended-leader`.
