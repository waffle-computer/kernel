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

## `Filesystem worker failed: uncaught error`

`runtime.filesystem.state.status` is `"failed"` and filesystem calls reject. The filesystem worker did not boot.

1. Open the browser Network tab and check for a 404 or MIME error on the worker URL.
2. In Vite, ensure `waffle()` from `@waffle-os/runtime/vite` is enabled so Vite does not strip `new Worker(new URL(..., import.meta.url))` during `optimizeDeps` or split worker chunks on WebKit.
3. In a manual build, verify `fs`, `processOwner`, `preview1` and `notification`
   for commands. Add `display` for graphics. OPFS with an `fs` factory requires
   `opfsIo`. Check the [worker entry table](guides/bundlers.md#non-vite-bundlers).

## Node cannot load the runtime or start a worker

In a source checkout, run `bun run prepare:package` at the root to generate
`packages/waffle/dist/`. For a packaged install, check the resolved package
version and its Node exports. Pass [`nodeWorkers()`](getting-started.md#run-on-node)
instead of browser worker URLs.

## `A live page runtime already owns this page`

A page may own only one live runtime at a time. You called `createRuntime()` again before `await runtime.dispose()` settled (common during Hot Module Replacement). Await disposal before constructing the replacement runtime.

## `Program name must be an absolute canonical file path`

`registerProgram("tool", ...)` rejects bare names and relative paths. Pass an absolute canonical path such as `/usr/bin/tool`, and write a regular executable file at that path with `runtime.filesystem.writeFile(path, marker, { mode: 0o755 })` before spawning. If you use `runtime.programs.onDemand(...)` or `installPrograms(...)`, Waffle creates the executable marker file automatically.

## A spawn ends with `start-failed`

Inspect `exit.error`:

| `error`   | Meaning                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `ENOENT`  | No file exists at the executable path (shell status 127).                                                                            |
| `EACCES`  | The path is a directory, a non-executable regular file (missing execute mode such as `0o755`), or a target refused by launchability or command-root policy (shell status 126). |
| `ENOTDIR` | A path component is a file. Check the executable and interpreter paths. |
| `ELOOP` | Resolve the symlink loop before retrying. |
| `EAGAIN` | Check process and launch capacity. Reap children before retrying. |
| `ENOEXEC` | Check the module format, imports and whether the prepared receipt matches the output bytes.                                                                                         |
| `EIO`     | A URL fetch failed or the adapter launcher threw.                                                                                    |
| `ENOMEM`  | Shared-memory admission or Wasm memory allocation was refused (common on Safari if declared maximums exceed the address-space cage). |

See [Host ABI](host-abi.md) for all startup error codes and [Shared-memory reservations](shared-memory.md) for Safari sizing guidance.

## A spawn hangs during startup

Call `(await runtime.processes()).startStates()` while it waits. Each row reports the `step` where startup paused and its timestamp. See [Process observation](process-observation.md#start-states).

## Files disappear after a page reload

The default filesystem is in memory. Set `filesystem: { storage: "opfs", name: "my-workspace" }` to persist files in OPFS, and call `flush()` or `writeFileDurable()` before closing the runtime. See [Persist the filesystem](guides/persist-the-filesystem.md).

## `VfsError` with code `WORKSPACE_BUSY`

Another runtime, usually in another tab, owns the workspace. Close that runtime first, or set `filesystem.onBusy` to `"wait"` so startup waits for the lease. Tabs cannot share a live workspace. See [Storage ownership](storage.md).

## `VfsError` with code `STORAGE_HANDOFF_TIMEOUT`

The runtime holds the workspace lock, but an OPFS file stayed held by another handle for the whole handoff budget, 20 seconds by default. A closing tab or worker usually still holds it, for example after a reload or after clearing site data on a live page. `error.detail` names the file and carries the browser's error. The `storage-handoff` startup stage reports the wait as it starts. Retry once the other page has closed, or raise `workspaceOwnership.handoffTimeoutMs`. See [Workspace leases](vfs.md#workspace-leases).

## `VfsError` with code `STORAGE_RESTART_REQUIRED`

The browser refused to open the workspace's OPFS directories with `InvalidStateError`. Chromium does this for the whole site after its data was cleared while a page was opening, creating or removing files in OPFS. Waffle lists the site's OPFS again before it reports this, so a site that works is never reported. `error.detail` names the path and carries the browser's error. Retrying, reloading and opening a new tab do not help. Clear the site's data again, or restart the browser. An app can clear the data itself: fetch a URL of its own server that answers with the header `Clear-Site-Data: "storage"`, then reload the page. Nothing is lost by it, since the first clear already deleted the workspaces and nothing could be saved since. If several tabs can do this, let only one, and have it open the workspace once more first: another tab may have repaired the site already, and a clear would then delete new work. See [Storage cleared under a live runtime](storage.md#storage-cleared-under-a-live-runtime).

## `VfsError` with code `CORRUPT_DISK`

The workspace's own bytes are damaged, or its extent files remain with no `meta` file, which a partially cleared site can leave behind. Retrying does not help. For a named root, dispose the runtime, call `workspaces.eraseCorrupt(name)` and boot again to start from an empty volume. See [Erase a corrupt named root](storage.md#erase-a-corrupt-named-root).

## `VfsError` with code `UNSUPPORTED_FORMAT`

The workspace was written by a newer or unsupported diskfs format. Waffle does not read or migrate that format and leaves the data untouched. Delete the old OPFS directory or open a different `filesystem.name`. See [Filesystem storage](vfs.md#formats).

## Unsupported import such as `runtime_proc.cwd`

The program and runtime may come from different releases. Check the
[host interface](host-abi.md#compatibility) of each package. Rebuild the
command with the matching sysroot. This checkout routes cwd through
`runtime_fs.cwd_route`.

## OPFS fails to open

`StorageUnavailableError` with code `STORAGE_UNAVAILABLE` means the browser
could not provide OPFS or Web Locks. Check access in the current origin and
browser context. Select memory explicitly only for disposable data.
For `CORRUPT_DISK`, preserve the original volume, stop writing and restore a
known good [archive](storage.md#archives) into a separate workspace.

## A host directory mount fails

Check the [Linux requirements](guides/node-host.md#read-a-linux-directory).
`ENOTSUP` can mean the wrong platform or worker. Use an absolute host path
and mount below the guest root. `EBUSY` can mean a previous mount still has
open references. Close them before attaching a different directory. Place
FIFOs and Unix sockets on tmpfs to avoid `EPERM` on host storage.
