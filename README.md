<h1 align="center">Waffle</h1>

<p align="center"><b>A POSIX and WASI operating-system kernel built natively for WebAssembly in the browser and Node.js.</b></p>

<p align="center">
  <a href="https://waffleos.dev/"><b>Website</b></a> ·
  <a href="docs/getting-started.md">Getting started</a> ·
  <a href="#performance-and-footprint">Performance</a> ·
  <a href="#kernel-subsystems">Subsystems</a> ·
  <a href="#upstream-userland-and-ecosystem">Userland</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/status.md">Status</a> ·
  <a href="https://github.com/waffle-computer/os">Waffle OS</a>
</p>

<p align="center">
  <a href="https://github.com/waffle-computer/kernel/actions/workflows/ci-main.yml"><img alt="CI status" src="https://github.com/waffle-computer/kernel/actions/workflows/ci-main.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/@waffle-os/runtime"><img alt="npm version" src="https://img.shields.io/npm/v/@waffle-os/runtime"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

Waffle is a browser and Node.js kernel written directly for WebAssembly programs. A page creates one runtime with `createRuntime()`. Every guest process borrows its shared filesystem, process table, pipes, Unix sockets, terminal control, loopback network, and display bridge instead of carrying its own isolated sandbox.

Most "OS in the browser" runtimes take one of a few paths. Whole-machine emulators (v86, QEMU) emulate a full PC and execute guest x86 or ARM binaries on an emulated CPU. Linux-in-Wasm kernels compile Linux itself to WebAssembly, pairing it either with an emulated user CPU (as in unkernel) or with Wasm user binaries (as in WasmLinux). Waffle takes the native browser kernel path: POSIX services implemented in the host with a VFS kernel worker, lazy process, network, and display services, and zero CPU emulation, running compiled WebAssembly programs directly on the host engine.

[Waffle OS](https://github.com/waffle-computer/os), shells ([Bash Web](https://github.com/waffle-computer/bash-web), unmodified `dash`), languages (CPython 3.15.2 with `os.fork()`, [Bun in the browser](https://bun.waffleos.dev/)), developer tools (unmodified Git 2.56.0, ripgrep, jq, bsdtar, coreutils), and C, C++20, Rust, and Wayland programs run as ordinary processes on the same kernel, hosted inside applications such as [Sprockt](https://sprockt.dev/).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/waffle-overview.dark.svg">
  <img alt="The page owns one runtime with a VFS kernel worker (OPFS or memory), a process table worker, a lazy loopback network with optional relay egress, and a lazy WebGL2 and WebGPU display worker. Guest workers run WASI Preview 1 over a 68 KiB SharedArrayBuffer filesystem lane and communicate through pipes, AF_UNIX sockets, and PTYs." src="docs/assets/waffle-overview.light.svg">
</picture>

## Why native WebAssembly

| Approach | Kernel | User space | Execution | Trade-off |
| --- | --- | --- | --- | --- |
| Whole-machine emulators (v86, QEMU) | Guest OS, emulated | Unmodified x86/ARM binaries | Emulated kernel and user CPU | Emulates guest hardware, including memory and I/O devices |
| Linux-in-Wasm + CPU emulator (such as unkernel) | Linux compiled to Wasm | Unmodified ARM64 binaries | Native Wasm kernel, emulated + JIT user CPU | Translates user-space CPU instructions |
| Linux-in-Wasm with Wasm userland (such as WasmLinux) | Linux compiled to Wasm | Programs compiled for Wasm | Native Wasm kernel and user code | Ships a full Linux kernel inside Wasm |
| Per-tool WASI shims | Host imports | Isolated Wasm modules | Host Wasm engine | No shared PIDs, pipes, signals, or VFS |
| **Waffle** | **POSIX kernel in the host** | **Wasm / WASI processes** | **Host Wasm engine, zero CPU emulation** | **Compile programs for Wasm; continuation `fork()` requires a prepared single-threaded command with private memory** |

Waffle skips hardware emulation completely. Guest code executes directly on V8, SpiderMonkey, or JavaScriptCore. Blocking POSIX and WASI calls stay synchronous inside guest workers via `Atomics.wait` on shared memory, so unmodified WASI Preview 1 binaries using supported imports run without Asyncify or JSPI today.

## Performance and footprint

`createRuntime()` starts the filesystem worker immediately. Optional services (the process supervisor, the loopback network, and the display owner and service worker) load on first use, so a page that only opens the filesystem never downloads or parses them.

Standalone minified bundles measured on 2026-12-14 (Bun 1.4.4 at [`1b6e7970d`](https://github.com/waffle-computer/kernel/commit/1b6e7970dca136f00bb14b9014547d52762d479a), `bun run size` and `bun run size:gpu`). Split paths count reachable chunks and overlap, so rows are not additive, and figures exclude guest programs.

| Component | Gzip size | Notes |
| --- | ---: | --- |
| WASI core | 34,511 B | Isolated core |
| Preview service worker | 1,541 B | Standalone service worker |
| Workspace entry (before opening a volume) | 26,402 B | `@waffle-os/runtime/workspaces` |
| VFS guest adapter | 24,670 B | Guest side of the shared-memory lane |
| OPFS I/O worker | 7,764 B | Loaded for OPFS roots |
| Filesystem kernel (single file) | 209,465 B | One worker owns every volume |
| Process implementation alone | 157,580 B | Loaded when the process service starts |
| Runtime entry through first spawn | 261,948 B | Split entry plus first process path |
| Loopback network | 51,731 B | Loaded on `runtime.network()`; includes code the runtime entry already loaded (measured 2026-12-22) |
| Display owner | 9,086 B | Loaded on `runtime.display()` |
| Display service worker (split before replay / single-file with replay) | 12,467 B / 50,294 B | Alternative service builds, started when presenting a surface (such as `presentShm()`); guest bridge is 6,784 B |

See [docs/benchmarks/README.md](docs/benchmarks/README.md) for the full component table and the measurement method.

## Quick start

This page describes the release on npm. This checkout is moving to a new kernel, and
[some of what it shows isn't built there yet](docs/status.md#this-checkout-is-between-two-kernels).

Install `@waffle-os/runtime`:

```sh
bun add @waffle-os/runtime
```

Enable the Vite plugin in `vite.config.ts`. In dev and preview it sends the `COOP`, `COEP`, and `CORP` headers that `SharedArrayBuffer` needs (including on `304 Not Modified`), excludes Waffle packages from `optimizeDeps`, and bundles workers into single files for WebKit.

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

Create one runtime per page, write a file, and run `grep` from a published [program release](docs/program-release.md):

```ts
// app.ts
import { createRuntime } from "@waffle-os/runtime";
import { defineProgramPackage } from "@waffle-os/runtime/programs";

const release = "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/";
const catalog = await (await fetch(new URL("catalog.json", release))).json();
const [grep] = catalog.families.find((family: { name: string }) => family.name === "grep").programs;
const tools = defineProgramPackage({
  name: "grep",
  programs: [{ path: grep.path, wasm: new URL(grep.wasm, release), prepared: grep.prepared }],
});

const runtime = createRuntime({ programs: { onDemand: [tools] } });

try {
  await runtime.filesystem.writeFile("/hello.txt", "alpha\nhello from waffle\n");
  const { stdout, exit } = await runtime.run("/usr/bin/grep", ["waffle", "/hello.txt"]);
  console.log(new TextDecoder().decode(stdout.bytes).trim(), exit);
} finally {
  await runtime.dispose();
}
```

The program installs as a lightweight marker, and Waffle downloads and compiles it on first run. Keep the `prepared` receipt: without it, Waffle rejects the released file with `ENOEXEC`.

- **Bundlers that do not rewrite internal worker URLs (`Bun.build`, `esbuild`) and production headers:** Pass explicit worker URLs or factories for `fs`, `processOwner`, `preview1`, `notification`, and optional `display`, and serve cross-origin isolation headers. For OPFS, an `fs` URL reuses that URL with `#opfs-io`, while an `fs` factory requires a separate `opfsIo: () => Worker` factory. See [Bundlers and production headers](docs/guides/bundlers.md).
- **Persistent storage:** Pass `filesystem: { storage: "opfs", name: "my-workspace" }` to persist files in OPFS across reloads. See [Persist the filesystem](docs/guides/persist-the-filesystem.md).
- **Node 26:** Pass `nodeWorkers()` with memory storage and optional Linux host directory mounts. See [Run Waffle on Node](docs/guides/node-host.md).

[Getting started](docs/getting-started.md) walks through the setup step by step. Check [release status](docs/status.md) before mixing published npm packages with a source checkout.

## Kernel subsystems

### Kernel-owned VFS and persistent workspaces

One VFS kernel worker owns every mounted volume: a tmpfs or OPFS diskfs root, tmpfs at `/run`, `/tmp`, and `/dev/shm`, procfs at `/proc`, and devfs at `/dev`. Each guest connection reaches it through a fixed 68 KiB shared-memory lane (4 KiB control, 64 KiB payload) and blocks in `Atomics.wait` until the reply lands. Nothing about a lane grows, keeping Safari's up-front shared-memory reservations small.

- **Storage:** `filesystem.storage` selects `"memory"` (default) or `"opfs"`. Persistent roots store extents in OPFS through an I/O worker pool and fail closed with `StorageUnavailableError` if OPFS or Web Locks are unavailable.
- **One owner per workspace:** A runtime holds an exclusive lease on its workspace. `onBusy: "error"` rejects a second owner with `WORKSPACE_BUSY`; `onBusy: "wait"` queues it instead. Tabs never share a live workspace.
- **Durability and shared memory files:** `flush()` syncs the root and `writeFileDurable()` writes and syncs one file. Guests also get `memfd_create` with seals, `shm_open`, and bounded writable `MAP_SHARED`.
- **POSIX semantics:** Recursive watches (`runtime.filesystem.watch()`), POSIX mode bits, umask, hard links, symlinks, FIFOs, lossless raw-byte pathnames, and `flock` / `fcntl` advisory and open-file-description (OFD) byte-range locks.
- **Scoped views and host mounts:** Confine a directory with `runtime.filesystem.root()`, share it with a Worker or iframe through a `RuntimeView`, or mount a Linux host directory when running on Node 26.
- **Workspace administration:** `@waffle-os/runtime/workspaces` creates, lists, inspects, removes, exports, and imports workspaces (`WAFDA001` archive stream) without loading the runtime.

Read [Filesystem storage](docs/vfs.md), [Storage ownership](docs/storage.md), and [Runtime views](docs/guides/runtime-views.md).

### Processes, fork, signals, IPC, and terminals

A dedicated process-table worker tracks PIDs, process groups, sessions, waits, and signals while each guest runs in its own worker with inherited file descriptors.

- **Supervisor, waits, and signals:** Real PIDs, jobs, sessions, Linux signal numbers 1 to 31 and 34 to 64, timers, `waitpid` and non-reaping `waitid`, job-wide signaling, and two-step kills that fence filesystem critical sections before terminating workers.
- **Wafflify interruption and continuation `fork()`:** WebAssembly loops cannot be preempted by the host. `crates/wafflify` instruments signal checkpoints (including across Wasm SIMD instructions) so `SIGINT` and `SIGKILL` stop CPU-bound guests cleanly, and rewrites prepared single-threaded WASI commands with private memory so `fork()` resumes in both parent and child.
- **Pipes and Unix sockets:** 64 KiB shared-memory pipe rings with per-producer ordering, plus pathname (`/tmp/app.sock`) and Linux abstract (`\0worker.sock`) `AF_UNIX` stream sockets with `SCM_RIGHTS` descriptor passing, `SO_PEERCRED`, and host listeners.
- **PTY and terminal control:** Single-owner kernel PTY pairs with Linux `termios` line discipline, `/dev/ptmx`, `/dev/pts/N`, `/dev/tty`, and `runtime.openTerminal()` / `spawn(..., { terminal })` with backpressured streaming, `SIGWINCH` resize, and foreground job signals.
- **Threads, memory groups, and dynamic linking:** WASI pthreads, shared-memory groups for multi-process PIE images, and position-independent shared libraries.

Read [Processes and IPC](docs/processes.md), [Threads and fork](docs/guides/threads-and-fork.md), [Unix sockets](docs/unix-sockets.md), and [Memory groups](docs/memory-groups.md).

### Networking, previews, and display

- **Virtual loopback TCP, UDP, and DNS:** `await runtime.network()` loads the network on first use. Guests bind and connect over virtual IPv4 and IPv6 TCP and UDP inside the tab with runtime-owned listener snapshots; external UDP and DNS forwarding require explicit host grants.
- **Browser preview router:** `@waffle-os/runtime/preview` routes HTTP requests and raw TCP upgrades from separate preview origins to a dev server listening inside a guest process.
- **Authenticated outbound relay:** `@waffle-os/relay` provides a host-injected connector for the native relay server (TCP over WebSocket and optionally WebTransport; UDP over WebSocket) while keeping credentials on the page.
- **Display, WebGPU, and Wayland clients:** `await runtime.display()` loads the display owner and starts its service worker on first surface presentation (`presentShm()`), supporting WebGL2 shared-pixel surfaces and WebGPU command replay. The static Wayland C SDK builds Wayland clients (such as `weston-simple-shm`); a desktop compositor lives in the OS layer.

Read [Networking](docs/network.md), [Preview URL contract](docs/preview.md), [Display and GPU](docs/guides/display-and-gpu.md), and [Wayland SDK](docs/sdk/wayland.md).

### Guest toolchains and SDKs

Compile upstream or custom guests targeting Waffle's sysroot and host ABI:

- **C and C++20:** Waffle `wasi-libc` with WASI SDK 35.0 ([Build C programs](docs/wasi-libc.md)) and CMake toolchain with Wasm exceptions ([Compile C++20](docs/cpp.md), tested against `yaml-cpp 0.9.0`).
- **Rust and Wayland:** Rust WASI target helper ([Build a Rust command](docs/sdk/rust.md)) and static Wayland client SDK ([Wayland SDK](docs/sdk/wayland.md)).
- **Preparation:** Inspect, validate, and transform Wasm binaries for interruption and `fork()` with [Wafflify](docs/contributor/wafflify.md).

## Upstream userland and ecosystem

Upstream Unix tools are built to `wasm32-wasip1` in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) and published as versioned `waffle-program-release/5` catalogs under `packages.waffleos.dev/v1/program-releases/` alongside runtime releases on npm ([Program releases](docs/program-release.md)). `@waffle-os/base` accepts permissive licenses (MIT, BSD, Apache, Unicode, Zlib, X11); copyleft and heavyweight runtimes stay opt-in.

The table below reflects the **published program catalog** (38 base commands including threaded `dd`; see [Release status](docs/status.md) for the legacy npm snapshot):

| Package | Commands / role | Upstream source | License |
| --- | --- | --- | --- |
| `@waffle-os/base` | 38 everyday commands (`coreutils`, `findutils`, `grep`, `ripgrep`, `sed`) | Permissive utility bundle | MIT (permissive dependencies) |
| `@waffle-os/coreutils` | 32 utilities (`cat`, `cp`, `cut`, `date`, `dd`, `echo`, `env`, `head`, `ls`, `mkdir`, `mv`, `nl`, `rm`, `seq`, `sleep`, `sort`, `tail`, `touch`, `tr`, `uniq`, `wc`, `which`, `clear`, 9 checksum tools) | uutils coreutils, ncurses `clear`, Waffle `which` | `MIT AND X11-distribute-modifications-variant` |
| `@waffle-os/findutils` | `find`, `xargs` | uutils findutils | `MIT` |
| `@waffle-os/grep` | `grep` | FreeBSD `grep` | `MIT AND BSD-2-Clause` |
| `@waffle-os/ripgrep` | `rg`, `rg-threads` | ripgrep | `MIT` (plus upstream notices) |
| `@waffle-os/sed` | `sed` | uutils sed | `MIT` |
| `@waffle-os/git-wasi` | `git` (native WASI with fork-to-exec) | Upstream Git 2.56.0 (`NO_PTHREADS`) | `GPL-2.0-only` |
| `@waffle-os/python` | `python` (single archive with stdlib and `os.fork()`) | CPython 3.15.2 | `MIT AND PSF-2.0` |
| `@waffle-os/awk` | `awk` | The One True Awk | `LicenseRef-Lucent-One-True-Awk` |
| `@waffle-os/jq` | `jq` | jq 1.8.2 + Oniguruma | `MIT` (plus upstream notices) |
| `@waffle-os/tar` | `tar` | libarchive `bsdtar` + zlib | `MIT` (plus upstream notices) |
| `@waffle-os/diffutils` | `diff`, `cmp` (opt-in) | GNU diffutils | `MIT AND GPL-3.0-or-later` |
| `@waffle-os/relay` | Outbound TCP/UDP relay client | Waffle relay transport | `MIT` |

Check the notices and effective SPDX expression in the exact archive you distribute, plus the source adaptation ledger in [docs/bun-patches.md](docs/bun-patches.md).

Built on top of Waffle in separate repositories:

- **[Waffle OS](https://github.com/waffle-computer/os):** Persistent browser workspace and shell built on the kernel.
- **[Bash Web](https://github.com/waffle-computer/bash-web):** Interactive POSIX/Bash shell with pipelines, job control, and terminal integration.
- **[Bun in the browser](https://bun.waffleos.dev/):** Browser build of Bun running TypeScript, tests, and dev servers as Waffle processes.
- **[Sprockt](https://sprockt.dev/):** Browser IDE combining Waffle storage, Bash Web, Git, dev servers, and live previews.

Read [Programs and userland](docs/programs.md) and [Runtime, program and sysroot compatibility](docs/reference/compatibility.md).

## Documentation

- [Getting started](docs/getting-started.md), [Bundlers and production headers](docs/guides/bundlers.md), and [Troubleshooting](docs/troubleshooting.md)
- [How Waffle works](docs/concepts.md), [Architecture](docs/architecture.md), and [Release status](docs/status.md)
- [Filesystem storage](docs/vfs.md), [Storage ownership](docs/storage.md), and [Shared-memory reservations](docs/shared-memory.md)
- [Processes and IPC](docs/processes.md), [Networking](docs/network.md), [Display and GPU](docs/guides/display-and-gpu.md), and [Programs and userland](docs/programs.md)
- [Host ABI](docs/host-abi.md), [Private authority](docs/private-authority.md), and [Benchmarks](docs/benchmarks/README.md)
- [Full docs index](docs/README.md) · [Development](docs/development.md) · [ADRs](docs/adr/)

## License

The runtime is [MIT](LICENSE). Program packages declare their own licenses. `@waffle-os/git-wasi` (`GPL-2.0-only`) and `@waffle-os/diffutils` (`MIT AND GPL-3.0-or-later`) are GPL programs that Waffle runs as processes. Copied or adapted upstream code is documented in [docs/bun-patches.md](docs/bun-patches.md) with third-party notices in [LICENSES/](LICENSES/). Report security issues through [SECURITY.md](SECURITY.md).
