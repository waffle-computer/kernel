# Troubleshooting

Match the error message you see, then apply the fix.

## `SharedArrayBuffer is not defined` or `Page runtime requires SharedArrayBuffer and cross-origin isolation`

The page is not cross-origin isolated. Waffle requires `SharedArrayBuffer` and dedicated module workers.

1. Run `crossOriginIsolated` in the browser console. It must print `true`.
2. Send these headers on the document response (including `304 Not Modified` responses for Safari):
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Cross-Origin-Embedder-Policy: require-corp`
   - `Cross-Origin-Resource-Policy: same-origin`
3. In Vite, add `waffle()` from `@waffle-os/runtime/vite` to `vite.config.ts` to configure these headers automatically.
4. Serve over HTTPS or `localhost`. A `file://` URL has no HTTP headers.
5. Call `probeRuntimeSupport()` from `@waffle-os/runtime` before `createRuntime()` if you want to show a fallback UI instead of throwing.

## `cannot load`, and the address of a Worker

The start fails, and every call rejects with a message such as `Worker 0: cannot load https://app.example/assets/worker-B3al92-T.js.` or `disk Worker: cannot load …`. The server doesn't have the file, or answers with another one, often the app's page.

1. Open the address. It must give JavaScript, with a content type for it and the isolation headers above.
2. In Vite, add `waffle()` from `@waffle-os/runtime/vite` to `vite.config.ts`, and publish all of `dist/`. After an update, reload the page: an old page asks for files that are gone.
3. If the address ends in `.ts`, your bundler hasn't made the runtime's Workers. `Bun.build` and `esbuild` don't. [Build them into a folder](guides/bundlers.md#without-vite) and name it with the option `files`.
4. With `files`, the folder needs all files of the table there, from the same version of `@waffle-os/runtime` as the page. If `programs/manifest.json` is missing, the start rejects with a `RuntimeFileError` that has its address.

## `Could not load`, and the address of `kernel.wasm`

The start fails with a `RuntimeFileError`. Its `url` is the address and its `reason` says what went wrong.

1. `REFUSED` comes with the HTTP status. For 404, publish `kernel.wasm` where the error says. With `files`, [copy it into that folder](guides/bundlers.md#without-vite).
2. `OTHER_VERSION` means that the server sent something else, often the app's page or the kernel of another version. The kernel and the Workers have to come from the same version of `@waffle-os/runtime` as the page. After an update, reload the page.
3. `UNREACHABLE` means that nothing came. Check the connection.
4. `FORBIDDEN` means that the file came, but the page's Content Security Policy lets it compile no WebAssembly. Add `'wasm-unsafe-eval'` to the policy's `script-src`, [for the page and its Workers](guides/bundlers.md#content-security-policy).

Once the file is right, the same page can start again. Call `await runtime.dispose()` on the runtime that failed, and then `createRuntime()`. Without the first call, the second one throws [`A live page runtime already owns this page`](#a-live-page-runtime-already-owns-this-page).

The error for `kernel-lanes.wasm` comes later, when a [program with an adapter](guides/program-adapters.md) starts, and [`onError`](runtime-startup.md#a-file-for-programs-with-an-adapter) receives it. The runtime goes on, so don't dispose it. Once the file is right, run the program again.

## `Broken kernel table`

The kernel found that its own tables contradict each other, which is a fault in Waffle. The message names the table and the row, such as `Broken kernel table: entry without child at row 12`. `onError` hears it once. Every waiting and every later call fails with the same error, `dispose()` too.

The runtime begins no other save then. One that was already on its way to the disk can still arrive, so a change that nobody has confirmed may be there or not. Load the page again and look at the files before you repeat a change, or it could be made twice. Report the message as a bug.

A start can find it too, while it opens the workspace. It fails with the same error, `onError` hears it, and nothing is saved. `dispose()` rejects with it then too.

## Node cannot load the runtime or start a worker

In a source checkout, run `bun run prepare:package` at the root to generate
`packages/waffle/dist/`. For a packaged install, check the resolved package
version and its Node exports. Leave out the option `workers`, which is for pages:
[on Node](guides/node-host.md) the runtime starts its own threads.

## `error TS1294`, `TS2550` or `TS6133` in `node_modules/@waffle-os/runtime`

`tsc` stops with messages such as `This syntax is not allowed when 'erasableSyntaxOnly' is enabled.` The package gives TypeScript its source, so your app's options apply to it too. Set [the three options of Getting started](getting-started.md#2-add-the-vite-plugin) in the `tsconfig` file that covers your app's source.

## `A live page runtime already owns this page`

A page may own only one live runtime at a time. You called `createRuntime()` again before `await runtime.dispose()` settled (common during Hot Module Replacement). Await disposal before constructing the replacement runtime.

## `Program path must be absolute`

`registerProgram("tool", ...)` rejects bare names and relative paths. Pass an absolute canonical path such as `/usr/bin/tool`. Don't write a file there first: `registerProgram`, `runtime.programs.onDemand(...)` and `installPrograms(...)` make the executable file themselves, and one that is already there is a `ProgramConflictError`.

## A spawn ends with `start-failed`

Inspect `exit.error`:

| `error`   | Meaning                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `ENOENT`  | No file exists at the executable path.                                                                            |
| `EACCES`  | The path is a directory, a non-executable regular file (missing execute mode such as `0o755`) or a path the program cannot access. |
| `ENOTDIR` | A path component is a file. Check the executable and interpreter paths. |
| `ELOOP` | Resolve the symlink loop before retrying. |
| `EAGAIN` | Check process and launch capacity. Reap children before retrying. |
| `ENOEXEC` | Check the module format, imports and whether the prepared receipt matches the output bytes. A program that calls `mmap` may need [a build with the pinned C library](reference/compatibility.md#programs-with-a-refused-mapping-call). |
| `EIO`     | The page could not load the program, or refused what it loaded. `onLoad` of `installPrograms` or `registerProgram` gets the reason. |
| `ETXTBSY` | Something wrote to the program's file while it was read. Start it again when the file is complete.                                   |
| `ENOMEM`  | Shared-memory admission or Wasm memory allocation was refused (common on Safari if declared maximums exceed the address-space cage). |

See [Host ABI](host-abi.md) for all startup error codes and [Shared-memory reservations](shared-memory.md) for Safari sizing guidance.

## `was prepared for another version of this runtime`

A build prepared the program with the tools of another version of `@waffle-os/runtime`, and this one can't run it. Build the program again with the tools of the version that your page uses, or take the program and the runtime from the same release. An ordinary WASI program that no build has prepared isn't affected.

Such a program ends with `EIO` or `ENOEXEC`. The reason comes to `onLoad` of `installPrograms` or `registerProgram`, or to `onError`. If you used [`programs.onDemand`](guides/configure-program-loading.md), look at `runtime.programs.get(name)?.state` before you dispose of the runtime. When its `kind` is `"error"`, read its `error`. The reason can also read `Prepared program is from wafflify revision 7; this runtime loads revision 8`. If `createRuntime()` throws that, a receipt in `preparedReceipts` is from another version.

## `Cannot fork`, or `fork` fails with `EIO`

The page needed `wafflify.wasm` for this `fork`, and the download failed. It needs that file when a program came without its [copies for `fork`](contributor/program-builds.md#make-the-copies-for-fork-in-the-build), or when these do not load either. The console shows a `RuntimeFileError` with the address and the HTTP status, or [`onError`](runtime-startup.md#files-that-fail-to-load-later) receives it.

If the program's file was changed or deleted while it runs, the page also loads the program itself again, from the package that installed it. The error then says why that failed, or that it is another program now. Once the package is being uninstalled, or the `signal` given to `installPrograms` is aborted, the page doesn't load it any more. A program that still runs then can go on forking if its file was unchanged when the uninstall began, or if its copies load. So don't change or delete the file of a program before you uninstall it.

1. For 404, publish `wafflify.wasm` where the error says. After an update, reload the page.
2. For HTTP 200, the server sent another file, often the app page. Return an error for unknown addresses, and serve `.wasm` files as `application/wasm`.
3. With no status, or with a cause named `DownloadTimeout`, check the connection and run the program again. `DownloadTimeout` means that the server stopped sending, or that the file took longer than 45 seconds.

If the error names a file such as `bash.fork.wasm`, `fork` still works, but the first one takes longer. Publish that file from the same build as the program. The cause says which SHA-256 the file has and which one the program expects.

A `CompanionRefusedError` is not a download problem. The runtime built rewind code for the program, and the browser refused it. Trying again gives the same error. Report it as a bug, with the message and the program.

`fork` fails with `EAGAIN` or `ENOMEM` for [other reasons](host-abi.md#continuation-fork).

## A spawn hangs during startup

Check the [startup stage and program state](process-observation.md#start-states).
If the browser has downloaded the program, check that the app is reading its
output and supplying the input it expects.

## A Wasm download is unexpectedly large

Some servers compress JavaScript but send `.wasm` files uncompressed.
[Check the response headers](guides/bundlers.md#without-vite)
on the deployed site.

## Files disappear after a page reload

The default filesystem is in memory. Set `filesystem: { storage: "opfs", name: "my-workspace" }` to persist files in OPFS, and call `sync()` or `writeFileDurable()` before closing the runtime. See [Persist the filesystem](guides/persist-the-filesystem.md).

## `VfsError` with code `WORKSPACE_BUSY`

Another runtime, usually in another tab, owns the workspace. Close that runtime first, or set `filesystem.onBusy` to `"wait"` so startup waits for the lease. Tabs cannot share a live workspace. See [Storage ownership](storage.md).

## `VfsError` with code `STORAGE_HANDOFF_TIMEOUT`

The runtime holds the workspace lock, but an OPFS file stayed held by another handle for the whole handoff budget, 20 seconds by default. A closing tab or worker usually still holds it, for example after a reload or after clearing site data on a live page. `error.detail` names the file and carries the browser's error. The `storage-handoff` startup stage reports the wait as it starts. Retry once the other page has closed, or raise `workspaceOwnership.handoffTimeoutMs`. See [Workspace leases](vfs.md#workspace-leases).

## `VfsError` with code `STORAGE_RESTART_REQUIRED`

Chromium can refuse to list the site's OPFS root after someone clears site data with a workspace
open. Waffle reports this error when the failed root still matches the browser's current root.
`error.detail` includes the path and browser error.

Save any work you can outside the site. Close the site's other tabs and reopen the workspace.
If the error persists, restart the browser. **Never clear site data automatically.** Another tab
may already have restored storage and saved files. Clearing again deletes those files and all
other data for the site. See [Storage cleared under a live runtime](storage.md#storage-cleared-under-a-live-runtime).

## `VfsError` with code `CORRUPT_DISK`

Waffle could not recover a usable volume. Keep the original if its contents matter.
To start over, [erase a corrupt named root](storage.md#erase-a-corrupt-named-root).
Erasing it destroys every file in it.

## `VfsError` with code `UNSUPPORTED_FORMAT`

Another version of Waffle saved the workspace, and this one can't read it. The data is untouched. When 0.0.169 to 0.0.212 saved it, the message says so: [copy the files out with that version](reference/compatibility.md#move-an-existing-workspace), or open another `filesystem.name`. If 0.0.212 opens the workspace but shows none of its files, use 0.0.204 instead. When a newer version saved it, open it with that one. Don't clear the site's data to get past this error, because that deletes the files. See [Filesystem storage](vfs.md#formats).

## Unsupported import such as `runtime_proc.cwd`

The program and runtime may come from different releases. Check the
[host interface](host-abi.md#compatibility) of each package. Rebuild the
command with the matching sysroot. With `waffle-process.o`, libc uses `runtime_fs.getcwd` and `runtime_fs.chdir`. A program that imports `runtime_fs.cwd_route` was built with Waffle libc 0.4.34 or older. One that imports `runtime_fs.mmap_shared_attach` or `runtime_fs.mmap_shared_detach` calls `mmap` and was built with 0.4.20 to 0.4.37. [Build it again](reference/compatibility.md#programs-with-a-refused-mapping-call).

## OPFS fails to open

`StorageUnavailableError` with code `STORAGE_UNAVAILABLE` means the browser
could not provide OPFS or Web Locks. Check access in the current origin and
browser context. Select memory explicitly only for disposable data.
For `CORRUPT_DISK`, preserve the original volume, stop writing and restore a
[backup of the files](reference/compatibility.md#move-an-existing-workspace) into a separate workspace.

## A host directory mount fails

Check the [Linux requirements](guides/node-host.md#use-a-linux-directory).
`ENOTSUP` can mean the wrong platform or worker. Use an absolute host path
and mount below the guest root. `EBUSY` can mean a previous mount still has
open references. Close them before attaching a different directory. Place
FIFOs and Unix sockets on tmpfs to avoid `EPERM` on host storage.
