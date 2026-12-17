---
"@waffle-os/runtime": patch
---

Breaking: the cooperative workspace takeover API is removed. `workspaces.requestTakeover()`, the `onReleaseRequest` and `releaseTimeoutMs` options of `workspaceOwnership` and `workspaces.open()`, and the `WorkspaceRelease*` types no longer exist, and one page can no longer ask another to give up a workspace. Use `joinWorkspace()` from `@waffle-os/runtime/workspaces` when several pages open the same workspace: one page leads and the others follow it, and a follower takes over when the leader closes. A hidden page frees its workspace by parking it (`workspaceOwnership.park`). To move a workspace by hand, dispose its runtime or close its session, then open it elsewhere; `onBusy: "wait"` waits for that.

`createBrowserWorkspacesApi()` no longer takes options, since its only one named the takeover channel, and `createWorkspacesApi()` no longer takes a `takeover` dependency.
