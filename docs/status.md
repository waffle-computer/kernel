# Release status

On 2026-12-14, the npm packages and the source tree had different host
interfaces. Use the [version matrix](reference/compatibility.md) to match a program release and sysroot to a runtime.

| Component     | Published on npm                                                                           | This checkout                                                                  |
| ------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Runtime       | [0.0.179](https://www.npmjs.com/package/@waffle-os/runtime/v/0.0.179), host interface 6    | Host interface 10                                                              |
| Base commands | [0.0.25](https://www.npmjs.com/package/@waffle-os/base/v/0.0.25), interface 4, 35 commands | Interface 10, 36 commands including threaded `dd`                              |
| C library     | Waffle libc 0.4.10                                                                         | [0.4.34](wasi-libc.md) with WASI SDK 35.0                                      |
| Storage       | Includes IndexedDB and automatic selection                                                 | Memory or OPFS only. [Export before upgrading](storage.md#before-you-upgrade). |

The [Vite example](getting-started.md) printed `hello from waffle` and exited
with code 0 in Chromium using the two npm versions above. This checks one command.
Release qualification requires [matching interfaces](host-abi.md#compatibility).
An older binary that imports `runtime_proc.cwd` cannot run against this checkout.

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
started at 12,467 gzip bytes. On 2026-12-22, `runtime.network()` loaded 51,138, some of
it already in the runtime entry.
These measurements overlap and exclude guest programs. See the
[full measurements and method](benchmarks/#bundle-sizes).
