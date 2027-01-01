# Release status

This documentation covers the [new kernel](architecture.md).
Runtime @@RUNTIME@@ and `@@PROGRAMS@@` have host interface @@INTERFACE@@. Programs prepared for
runtime 0.0.212, which had interface 10, don't start.
[Troubleshooting](troubleshooting.md#was-prepared-for-another-version-of-this-runtime) says how you notice.
A program prepared for runtime 0.0.213 can fail with `ENOEXEC` too, if it imports `exec_access`, `inherited_fd`, `interrupted`,
`job_of`, `kill_job`, `pipe`, `poll` or `wait_job` from `runtime_proc`.
[Build it again](reference/compatibility.md#programs-with-an-old-process-call) with the pinned libc. The programs of
`@@PROGRAMS@@` don't import any of them.
See the [version matrix](reference/compatibility.md) before installing programs. Back up files with the app that wrote them
[before changing storage formats](storage.md#before-you-upgrade).

## Supported calls

This release does not support shared memory between programs, file descriptors in socket messages or `readRects`.
Threads of one program can share memory. Unix stream sockets carry bytes.
The filesystem methods `openReadFileHandle`, `closeReadFileHandle`, `readRects`
and `createReadRectsPort` reject.

Some public types describe calls that are still unavailable. Passing an
unsupported option can throw even before the runtime returns.

The right column lists known gaps. Many calls throw or reject with `NotBuiltYet`. Others return an error
specific to the operation.

| Works now                                                                                                                                    | Not built yet                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `createRuntime()` on a page, in Node and in Bun, `dispose()` and `probeRuntimeSupport()` | Calls of `runtime.filesystem` for a folder of the computer in Node and Bun |
| Options for the start, the volume, the Workers and the runtime's files, `runtimeAvailability()`, `filesystem.ready()` and `onOwnershipLost`  | `workers.media` and `workers.audioWorklet`                                               |
| `run()` and commands with input, output and error streams | The options `audio` and `media` of a command |
| `openTerminal()` and a command's `terminal` option                                                                                           |                                                                                          |
| `boot()` with its console, further terminals, `graphics`, `result` and `forceStop()`                                                         |                                                                                          |
| Whole files by path, directories and file watches                                                                       | `mounts.bind()`, `noexec` of `tmpfs`, `maxBytes` of the root, `detach` of a mount in use |
| `filesystem.root()` and `filesystem.reconcile()`: folders, open files, locks, replaced files and files that wait for their contents | In a rooted folder: `replaceContent`, `watch`, `rename` with `exchange` and `FileStage.seal()` |
| Pipes, signals, `fork`, threads, terminals and sockets inside a program                                                                      | Memory groups and shared file mappings              |
| Programs of a core and libraries, with [`linkedSource()`](guides/link-libraries.md)                                                          |                                                                                          |
| Files in memory or OPFS, `runtime.mounts`, `workspaces.eraseCorrupt()`, and `joinWorkspace()` with `lease.serve()` for several tabs          |                                                                                          |
| `runtime.display()`: surfaces, and the graphics card for programs through graphics sessions | `runtime.audio()` and `runtime.media()`: sound, and the browser's coders for sound and video |
| `network().listenLocal()`: a service of the page answers programs on a Unix socket, with bytes                                               | Files, pipes, file modes and `graphicsEligible` of a local listener                      |
| `network().lookup()`: the addresses of a name, as `getaddrinfo` finds them in a program                                                      |                                                                                          |
| `getListenerSnapshot()`, `subscribeListeners()` and `resolveListener()` of the network: the servers of programs, and a way to each           |                                                                                          |
| Option `networkEgress` of a command: its programs reach other computers over TCP and find their names                                        | Datagrams to other computers                                                             |
| Installed programs: `registerProgram()`, `installPrograms()`, `defineProgramPackage()`, `runtime.programs` and the option `preparedReceipts` | Launchers of program packages, the `script` option of `registerProgram()`, and the option `memoryGroups` |
| Programs that bring JavaScript of their own, on a page: [`registerAdapter()`](guides/program-adapters.md), and `connect` for a port to each  |                                                                                          |
| `sharedMemory.snapshot()`, and `sharedMemory.check()` [as an estimate](shared-memory.md#what-is-charged) |  |

The [import index](host-abi.md#import-index) lists the guest imports that aren't built yet.

These package entries are gone: `./adapter/*`, `./workers/fs`, `./workers/preview1`,
`./workers/notification`, `./workers/process-owner` and `./testing/storage-runner`. `./workers/display`, `./workers/media` and `./workers/audio-worklet` stay.

`./testing/filesystem` works in Bun and Node.

In Node and Bun, `createRuntime()` needs no option, and starts without any program.
[Run Waffle on Node or Bun](guides/node-host.md) says what differs from a page. On Linux, programs can [read and change a folder of the computer](guides/node-host.md#use-a-linux-directory), but the calls of `runtime.filesystem` can't yet.

### Booted systems

When you boot a system, check how it ends.

- `boot()` doesn't reject when its executable doesn't exist. The system is over at once, and `result`
  says that process number 1 failed to start.
- `dispose()` keeps the output that nobody has read yet. Each terminal of the system can still be read
  to its end afterwards.

### Files the app has to serve

With `waffle()`, Vite bundles the runtime Workers and Wasm files. Publish the entire build.
Without a bundler that does this, name their folder with `createRuntime({ files: "./runtime/" })`.
[Bundlers](guides/bundlers.md#without-vite) says what belongs in it. A page that serves them at the site root uses `files: "/"`.

Whoever serves the runtime's `runner.js`, which Vite calls `assets/runner-<hash>.js`, has to send
[a header of its own](guides/program-adapters.md#send-this-header-with-the-runner) with it. Without that header, a
program's own JavaScript can make requests as the page's user.

The test suite `vite-app` builds such an app from the packed package. The suites `package` and `under-path`
have the files at the root and in a folder.

### Files in `/etc`

`/etc/hosts`, `/etc/resolv.conf` and `/etc/services` are ordinary files that belong to root, with mode `0644`.
A start adds those that are missing and leaves the others as they are, so a saved volume keeps its own.

## Limits and known faults

- The page's own file calls can have 1,024 files open. All [rooted folders](vfs.md#open-files-and-locks) together can have another 1,024.
- An epoll instance can itself be watched 32 times. See [event limits](host-abi.md#event-limits).
- [WebKit can freeze a page with saved storage](storage.md#when-a-page-freezes-in-webkit).
  Close the frozen tab and reopen the site.
- [Shared memory](shared-memory.md) can reserve its entire maximum on Safari.

## Host coverage

The [browser suites](development.md#run-the-browser-suites) exercise Chromium,
Firefox and WebKit. A WebKit run does not establish results for Safari or an iPhone.
Use [the support probe](guides/bundlers.md#checking-browser-support-before-booting)
to check Workers, shared memory and JSPI.
