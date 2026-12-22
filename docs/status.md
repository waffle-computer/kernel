# Release status

As of 2026-12-22 the runtime on npm and the source tree share host interface 10. The program
packages on npm are older and don't match either. Take programs from a
[program release](program-release.md) instead, and use the
[version matrix](reference/compatibility.md) to match a release and sysroot to a runtime.

| Component               | Published                                                                                                                                                | This checkout                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Runtime                 | [0.0.211](https://www.npmjs.com/package/@waffle-os/runtime/v/0.0.211) on npm, host interface 10                                                          | Host interface 10, with unreleased changes                                                   |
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

## What the source tree supports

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
