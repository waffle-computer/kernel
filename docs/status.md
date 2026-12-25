# Release status

As of 2026-12-24 the runtime on npm has host interface 10 and the source tree has 11: a program
prepared for one is refused by the other. The program packages on npm are older and don't match
either. Take programs from a [program release](program-release.md) instead, and use the
[version matrix](reference/compatibility.md) to match a release and sysroot to a runtime.

| Component               | Published                                                                                                                                                | This checkout                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Runtime                 | [0.0.212](https://www.npmjs.com/package/@waffle-os/runtime/v/0.0.212) on npm, host interface 10                                                          | Host interface 11, with unreleased changes                                                   |
| Programs                | [`programs-v0.0.43`](https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/catalog.json), interface 10                                      | Built in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) |
| Program packages on npm | [`@waffle-os/base` 0.0.25](https://www.npmjs.com/package/@waffle-os/base/v/0.0.25) and its families, interface 4. They don't run on the current runtime. | Not published from this repository                                                           |
| C library               | Waffle libc 0.4.34                                                                                                                                       | [0.4.34](wasi-libc.md) with WASI SDK 35.0                                                    |
| Storage                 | Memory or OPFS. Older runtimes also had IndexedDB: [export before upgrading](storage.md#before-you-upgrade).                                             | Memory or OPFS                                                                               |

The [Vite example](getting-started.md) printed `hello from waffle` and exited
with code 0 in Chromium, Firefox and WebKit using the runtime and program release above.
This checks one command. Release qualification requires
[matching interfaces](host-abi.md#compatibility). With `@waffle-os/base` 0.0.25 the same
command fails with `ENOEXEC`, because its binaries import `runtime_proc.cwd`, which the current
runtime no longer has.

## This checkout is between two kernels

The process and file code of release 0.0.212 has been removed, and `createRuntime()` starts the
kernel that replaces it. [Kernel architecture](architecture.md) describes the new one. The other
pages here still describe the release. Install it from npm to use what they show. A call that isn't built yet throws an error that names it, such as
`mounts.bind is not built yet`.

| Works now                                                                                                                                    | Not built yet                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `createRuntime()` on a page, in Node and in Bun, `dispose()` and `probeRuntimeSupport()`                                                     | Folders of the computer as mounts in Node and Bun                                           |
| Options for the start, the volume and the Workers, `runtimeAvailability()`, `filesystem.ready()` and `onOwnershipLost`                       | `workers.display`, `workers.media` and `workers.audioWorklet`                               |
| `run()` and commands with input, output and error streams                                                                                    |                                                                                             |
| `openTerminal()` and a command's `terminal` option                                                                                           |                                                                                             |
| `boot()` with its console, further terminals, `result` and `forceStop()`                                                                     | The option `graphics` of `boot()`                                                           |
| Whole files by path: every `filesystem` call except those on the right                                                                       | `mounts.bind()`, `noexec`, `maxBytes` of the root, and `detach` of a mount in use           |
| `filesystem.root()` and `filesystem.reconcile()`: folders, open files, locks and replaced files                                              | `replaceContent`, `createPending`, `fillPending` and `watch` of a rooted folder             |
| Pipes, signals, `fork`, threads, terminals and sockets inside a program                                                                      | Shared memory and memory groups in a program: these imports answer `ENOSYS`                 |
| Programs of a core and libraries, with [`linkedSource()`](guides/link-libraries.md)                                                          |                                                                                             |
| Files in memory or OPFS, `runtime.mounts`, `workspaces.eraseCorrupt()`, and `joinWorkspace()` with `lease.serve()` for several tabs          |                                                                                             |
| `network().listenLocal()`: a service of the page answers programs on a Unix socket, with bytes                                               | Files, pipes, file modes and `generation` of a local listener                               |
| `network().lookup()`: the addresses of a name, as `getaddrinfo` finds them in a program                                                      |                                                                                             |
| `getListenerSnapshot()`, `subscribeListeners()` and `resolveListener()` of the network: the servers of programs, and a way to each           |                                                                                             |
| Option `networkEgress` of a command: its programs reach other computers over TCP and find their names                                        | Datagrams to other computers                                                                |
|                                                                                                                                              | Windows, graphics and sound                                                                 |
| Installed programs: `registerProgram()`, `installPrograms()`, `defineProgramPackage()`, `runtime.programs` and the option `preparedReceipts` | Program adapters and launchers, `argv0`, and the option `memoryGroups`                      |
| `sharedMemory.snapshot()`, `sharedMemory.check()`, and a system that doesn't fit the option `sharedMemory` doesn't start                     | Refusing a program whose shared memory is over the limit: it runs, and `onError` is told    |

The [import index](host-abi.md#import-index) lists the guest imports that aren't built yet.

These package entries are gone: `./adapter/*`, `./workers/fs`, `./workers/preview1`,
`./workers/notification`, `./workers/process-owner` and `./testing/storage-runner`. `./workers/display`, `./workers/media` and `./workers/audio-worklet` stay.

`./testing/filesystem` works in Bun and Node.

In Node and Bun, `createRuntime()` needs no option, and starts without any program.
[Run Waffle on Node or Bun](guides/node-host.md) says what differs from a page. Folders of the computer can't be mounted yet.

### Booted systems

Two things differ from the release:

- `boot()` doesn't reject when its executable doesn't exist. The system is over at once, and `result`
  says that process number 1 failed to start.
- `dispose()` keeps the output that nobody has read yet. Each terminal of the system can still be read
  to its end afterwards.

### Files the app has to serve

On a page, `createRuntime()` loads these from the root of the site. The option `workers` names another place for a
Worker: `program`, `disk`, `lanes` or `runner`. No package entry has the Workers yet, and the
Vite plugin doesn't build them. In a clone of this repository, bundle each source for the browser.

| File                                                  | Made from                                                                                                                                                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/worker.js`                                          | `packages/waffle/kernel/worker/worker.ts`                                                                                                                                                          |
| `/disk-worker.js`                                     | `packages/waffle/kernel/page/disk-worker.ts`                                                                                                                                                       |
| `/admission-worker.js`                                | `packages/waffle/kernel/worker/admission/worker.ts`, which checks large programs                                                                                                                   |
| `/lane-worker.js`                                     | `packages/waffle/kernel/lane/worker.ts`, only for programs that run JavaScript in their Worker                                                                                                     |
| `/runner.js`                                          | `packages/waffle/kernel/lane/runner.ts`, one for each such program                                                                                                                                 |
| `/wafflify.wasm`                                      | `packages/waffle/interrupt/wafflify.wasm`, which programs need for `fork`                                                                                                                          |
| `/programs/manifest.json` and `/programs/<name>.wasm` | The programs of the system: `{ "programs": [{ "id": "cat", "path": "/usr/bin/cat", "aliases": [] }] }`                                                                                             |
| `/programs/<name>.fork.wasm` and `.fork-rest.wasm`    | The copies of functions that the program needs for `fork`, if its [build made them](contributor/program-builds.md#make-the-copies-for-fork-in-the-build). The program's row names them in `copies` |

The site of the test suite `package` in
[`sites.ts`](../packages/waffle/tests/kernel/runner/sites.ts) serves them this way.

### Files in `/etc`

`/etc/hosts`, `/etc/resolv.conf` and `/etc/services` are ordinary files that belong to root, with mode `0644`.
A start adds those that are missing and leaves the others as they are, so a saved volume keeps its own.

### Names of open files

`readlink` of `/proc/PID/fd/N` answers the name that the file was opened by, as on Linux. The release
answers the file's first remaining name. When the name or a folder above it is moved, the link says the
new path. A later name of the same file changes nothing.

These differ from Linux:

- When the name that the file was opened by has been removed or replaced, the link says `/ (deleted)`.
  Linux puts the old path before ` (deleted)`. Both say so also when the file has other names.
- `/proc/PID/exe` looks up the path that the program was started from. After that file was moved it says
  the old path with ` (deleted)`, where Linux says the new one. After another file took its place it says
  the path without ` (deleted)`.
- A folder that a program watches hears of changes through a file that is open. After the file's name in
  that folder is gone, Linux still tells the folder about it under the old name, unless the watch has
  `IN_EXCL_UNLINK`. Waffle tells the folder of another name of the file, if there is one.

## What the release supports

| Area                                       | Capability and limits                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Filesystem](vfs.md)                       | Hard links, byte paths, FIFOs, watches, `flock` and `fcntl` locks. Inodes store numeric owners. Guests cannot switch effective identity.                           |
| [Shared files](vfs.md#shared-memory-files) | `memfd_create`, seals, `shm_open` and bounded writable `MAP_SHARED` with one active producer.                                                                      |
| [Processes](processes.md)                  | Jobs, sessions, PTYs, pthreads, signals and timers. `waitpid` selects a PID, any child, the caller's group or a named group. `waitid` can observe without reaping. |
| [Fork](processes.md#fork-via-wafflify)     | Prepared private and supervised pthread commands can fork. Only the caller resumes in the child. Memory groups and graphics launches are excluded.                 |
| [Sockets](unix-sockets.md)                 | Pathname and abstract Unix streams, `SCM_RIGHTS` for files and pipe ends, `SO_PEERCRED` and host listeners.                                                        |
| [Network](network.md)                      | Virtual IPv4 and IPv6, TCP, UDP, DNS forwarding and optional relay egress. [Previews](preview.md) route to guest servers.                                          |
| [Embedding](concepts.md)                   | Scoped `RuntimeView` ports, [Node 26](getting-started.md#run-on-node) worker factories and Linux host directory mounts.                                            |
| [Display](host-abi.md#webgpu-presentation) | WebGL2 or Canvas 2D shared-pixel presentation and WebGPU command replay. The static Wayland SDK builds clients. A desktop compositor belongs to the OS.            |
| [Guest tools](programs.md)                 | C, [C++20](cpp.md), Rust targets, upstream Git 2.56.0 via `git-wasi` and CPython 3.15.2 with an archived standard library.                                         |

## Host coverage

The [browser suites](development.md#run-the-browser-suites) exercise Chromium,
Firefox and WebKit. WebKit runs do not establish results for desktop Safari or
physical iPhones. Check [shared-memory reservations](shared-memory.md) before
choosing Wasm maxima. `probeRuntimeSupport({ jspi: true })` tests JSPI
availability only. Synchronous guest calls still use shared memory.

## Bundle sizes

Measured on 2026-12-14 with Bun 1.4.4 at [d1db76c1f](https://github.com/waffle-computer/kernel/commit/d1db76c1fe3db1164dcbe2709b35b45427e9c93f).
The isolated WASI core was 34,511 gzip bytes. The runtime entry and first
process import together were 261,948 gzip bytes. The split display service
started at 12,467 gzip bytes. On 2026-12-22, `runtime.network()` loaded 51,731, some of
it already in the runtime entry.
These measurements overlap and exclude guest programs. See the
[full measurements and method](benchmarks/#bundle-sizes).
