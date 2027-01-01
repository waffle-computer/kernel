---
"@waffle-os/runtime": patch
---

What to change in an app that used 0.0.212:

- **Programs.** [Prepare again](https://github.com/waffle-computer/kernel/blob/main/docs/contributor/program-builds.md#build-programs-for-one-version-of-the-runtime) each program that you ship prepared. 0.0.212 had host interface 10, and this version has 11. A program that imports an old process call, such as `job_of` or `poll`, fails with `ENOEXEC`. Waffle libc 0.4.34 and older can bring these two in, so build with the current one.
- **Saved workspaces.** This version can't read what 0.0.169 to 0.0.212 saved with `storage: "opfs"`. When only such a workspace has the name, a start and `workspaces.eraseCorrupt(name)` fail with `UNSUPPORTED_FORMAT` and leave it as it is. When a workspace that this version saved has the same name, that one goes first: a start opens it, and `eraseCorrupt(name)` looks only at it and **deletes it if it is corrupt**. Neither says anything about the old one. [Copy the files out with the old version](https://github.com/waffle-computer/kernel/blob/main/docs/reference/compatibility.md#move-an-existing-workspace). Workspaces in IndexedDB, and those that a version before 0.0.169 saved in OPFS, aren't found at all.
- **Missing files in 0.0.212.** If it opens a workspace but shows none or only some of its files, look with 0.0.204 too. This happens on a site where 0.0.204 or an older version ran after a newer one. From 0.0.205 on, a new site has its workspaces in another folder, and 0.0.212 looks only there. Both folders can have a workspace of the same name, each with other files.
- **Options that are gone.** `onProcessAdmission`, `observeOperations`, `hostIdentity`, `processHost`, and `fs`, `opfsIo`, `preview1`, `notification` and `processOwner` of `workers`. `createRuntime()` throws a `TypeError` if one of them is set.
- **Your own disk Worker.** An app that gave `workers.fs` and `workers.opfsIo` removes both, and the runtime starts its own. If the page has to make it itself, pass it as [`workers.disk`](https://github.com/waffle-computer/kernel/blob/main/docs/guides/bundlers.md#without-vite).
- **Options that aren't built yet.** `memoryGroups`, `launcher` of `programs`, and `media` and `audioWorklet` of `workers`. `createRuntime()` throws `NotBuiltYet` if one of them is set.
- **Node and Bun.** Leave out `workers`. `nodeWorkers()` is gone, and the runtime starts its own threads.
- **Adapters.** `registerAdapter()` takes [the address of a module](https://github.com/waffle-computer/kernel/blob/main/docs/guides/program-adapters.md) instead of a function, and works only on a page.
- **`argv0`.** Leave it out of a package's program. Each program gets the `argv` that it is started with.
- **Saving.** In place of `filesystem.flush()`, call `sync()`. Nothing replaces `filesystem.drain()`, which also waited for reads under way. First await the operations that have to finish, then call `sync()`.
- **Several tabs.** `connectRuntimeView()` and `createViewPort()` are gone. Another tab can show terminals through `joinWorkspace()` and [`lease.serve()`](https://github.com/waffle-computer/kernel/blob/main/docs/guides/runtime-views.md), which 0.0.212 has too. Its `output` now carries frames instead of bytes. Nothing replaces a view of a folder or a picture.
- **Workspaces.** The object `workspaces` has only `eraseCorrupt()` left. A runtime opens its workspace with `filesystem: { storage: "opfs", name }`.
- **Rooted folders.** `stageTree()`, `publishTree()`, `unpublishTree()` and `statMany()` are gone.
- **Network.** `network().createHelper()` is gone. The option `networkEgress` of a command gives its programs a way out.
- **Also gone:** `processes()`, `registerHostAdapter()`, `retainConsumer()`, `operationDiagnostics()`, `identities` and `hostIdentity` of the runtime, `display().grant()`, packages with a `command` that runs on the page, and modules registered with `cooperative: true`.
- **Package entries that are gone:** `./adapter/*`, `./workers/fs`, `./workers/preview1`, `./workers/notification`, `./workers/process-owner` and `./testing/storage-runner`.

[`linkedSource()`](https://github.com/waffle-computer/kernel/blob/main/docs/guides/link-libraries.md) replaces `prepareLinkPlan()`:

- Instead of `prepareLinkPlan(plan)` with `module: plan.entryModule` and `linkPlan: plan.shared` in the Worker's request, pass `source: linkedSource(plan)`.
- An adapter, `linkedWorkerHooks()` and `instantiateLinkPlan` in your own Worker aren't needed any more. The program runs in the kernel's Workers.
- Leave out `cooperative: true` and `checkpoint` of each part. `initializeMemory`, `initialize`, `reserve` and `id` stay the same.
- The hook `instantiated` read the core's data before the constructors. Do that in a function of the core, and name it last in the core's `initializeMemory`.
- Instead of `plan.memberModule(id)` for checks of your own, compile the part yourself in its `source` function, before you return its bytes.
