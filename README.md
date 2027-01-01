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

Create one runtime per page with `createRuntime()`. Programs share a filesystem, pipes, terminals and a loopback network. The browser runs their WebAssembly directly.

Several programs can share a Worker. When one blocks on a pipe, JavaScript Promise Integration (JSPI) lets the Worker run another. The kernel keeps process and file tables in shared memory. A disk Worker saves changes to the browser's Origin Private File System (OPFS).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/waffle-overview.dark.svg">
  <img alt="The page owns one runtime. Program Workers use shared kernel tables for files, processes, pipes, sockets and terminals. A disk Worker handles storage." src="docs/assets/waffle-overview.light.svg">
</picture>

## Performance and footprint

A runtime loads the kernel, `kernel.wasm`, and starts its first program Worker right away. With OPFS it starts the disk Worker too. A memory-only runtime starts that Worker when files need more room. Programs installed on demand load on first use. A prepared program can load additional code the first time it forks. The first program with a [JavaScript adapter](docs/guides/program-adapters.md) loads `kernel-lanes.wasm`.

See [how to measure a build](docs/benchmarks/README.md) and [how to check Wasm compression](docs/guides/bundlers.md#without-vite).

## Quick start

Use a browser with module Workers, shared memory and JSPI. [Release status](docs/status.md) lists what works and what isn't built yet. Take programs and runtime [from versions that belong together](docs/reference/compatibility.md).

Install `@waffle-os/runtime`:

```sh
bun add @waffle-os/runtime
```

Enable the Vite plugin in `vite.config.ts`. In dev and preview it sends the `COOP`, `COEP`, and `CORP` headers that `SharedArrayBuffer` needs (including on `304 Not Modified`), excludes Waffle packages from `optimizeDeps`, and builds each Worker as one file. You copy no files: Vite finds the runtime's Workers in the package.

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

[Compile the hello example](docs/guides/run-a-wasi-program.md#compile-a-guest) to `public/hello.wasm`. In the app's entry module, install the command and run it.

```ts
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage } from "@waffle-os/runtime/programs"

const tools = defineProgramPackage({
  name: "hello",
  programs: [{ path: "/usr/bin/hello", wasm: new URL("/hello.wasm", location.href) }],
})
const runtime = createRuntime({ programs: { onDemand: [tools] } })
try {
  await runtime.programs.ready
  const { stdout, exit } = await runtime.run("/usr/bin/hello")
  console.log(new TextDecoder().decode(stdout.bytes).trimEnd(), exit)
} finally {
  await runtime.dispose()
}
```

The example prints `hello from a guest`. The program deliberately exits with code 7.

- **Without Vite:** `Bun.build` and `esbuild` don't make the runtime's Workers. Build them into a folder, name it with `createRuntime({ files: "./runtime/" })`, and send the isolation headers from your server. See [Bundlers and production headers](docs/guides/bundlers.md#without-vite).
- **Persistent storage:** Pass `filesystem: { storage: "opfs", name: "my-workspace" }` to persist files in OPFS across reloads. See [Persist the filesystem](docs/guides/persist-the-filesystem.md).
- **Node 26:** Use `createRuntime()` with no options. On Linux, programs can also use a mounted host directory. See [Run Waffle on Node](docs/guides/node-host.md).

[Getting started](docs/getting-started.md) walks through the setup step by step and [runs `grep` from a published program release](docs/getting-started.md#4-run-a-released-program).

## Kernel subsystems

### Kernel-owned VFS and persistent workspaces

The default root lives in memory. Set `filesystem: { storage: "opfs", name: "project" }` to save it across visits. A workspace has one volume file and one writer. Other tabs can [follow its terminals](docs/guides/runtime-views.md).

`/tmp` is part of the root, including on a saved disk. Waffle empties it at every start. The default `/run` and `/dev/shm` mounts stay in memory. Use `await runtime.filesystem.sync()` to save changes or `writeFileDurable()` to write and sync a file.

See [files and mounts](docs/vfs.md), [storage ownership](docs/storage.md) and [permissions](docs/permissions.md).

### Processes, fork, signals, IPC, and terminals

Start a command with `run()` for collected output or `spawn()` to signal it while it runs. Each command leads a process tree. Use `openTerminal()` to attach a PTY. To start a whole system with PID 1 and a console, call `boot()` on a fresh runtime.

Wafflify prepares programs for continuation `fork()`. In a pthread program, only the calling thread resumes in the child. Programs can also start children with `posix_spawn()`, connect through pipes or Unix sockets, and wait for events with `poll` and `epoll`.

Read [Processes and IPC](docs/processes.md), [Threads and fork](docs/guides/threads-and-fork.md), [Unix sockets](docs/unix-sockets.md), and [limits on sharing](docs/memory-groups.md).

### Networking, previews, and display

- **Virtual loopback TCP, UDP, and DNS:** `await runtime.network()` loads the network on first use. Guests bind and connect over virtual IPv4 and IPv6 TCP and UDP inside the tab with runtime-owned listener snapshots; the page can grant outbound TCP and DNS to individual commands.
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

Upstream Unix tools are built to `wasm32-wasip1` in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) and published as versioned `waffle-program-release/7` catalogs under `packages.waffleos.dev/v1/program-releases/` alongside runtime releases on npm ([Program releases](docs/program-release.md)). `@waffle-os/base` accepts permissive licenses (MIT, BSD, Apache, Unicode, Zlib, X11); copyleft and heavyweight runtimes stay opt-in.

The table lists program families from the build recipes. The [version matrix](docs/reference/compatibility.md) explains how to match programs to a runtime.

| Package | Commands / role | Upstream source | License |
| --- | --- | --- | --- |
| `@waffle-os/base` | 48 everyday commands (`coreutils`, `ripgrep`) | Permissive utility bundle | MIT (permissive dependencies) |
| `@waffle-os/coreutils` | 46 utilities, such as `cat`, `cp`, `date`, `dd`, `env`, `ls`, `sort`, `tr`, `which`, `clear` and 9 checksum tools | uutils coreutils, ncurses `clear`, Waffle `which` | `MIT AND X11-distribute-modifications-variant` |
| `@waffle-os/ripgrep` | `rg`, `rg-threads` | ripgrep | `MIT` (plus upstream notices) |
| `@waffle-os/git-wasi` | `git` (WASI) | Upstream Git 2.56.0 (`NO_PTHREADS`) | `GPL-2.0-only` |
| `@waffle-os/python` | `python` (single archive with stdlib and `os.fork()`) | CPython 3.15.2 | `MIT AND PSF-2.0` |
| `@waffle-os/awk` | `awk` | The One True Awk | `LicenseRef-Lucent-One-True-Awk` |
| `@waffle-os/jq` | `jq` | jq 1.8.2 + Oniguruma | `MIT` (plus upstream notices) |
| `@waffle-os/tar` | `tar` | libarchive `bsdtar` + zlib | `MIT` (plus upstream notices) |
| `@waffle-os/diffutils` | `diff`, `cmp`, `diff3`, `sdiff` (opt-in) | GNU diffutils | `MIT AND GPL-3.0-or-later` |
| `@waffle-os/sed`, `@waffle-os/grep`, `@waffle-os/findutils`, `@waffle-os/gzip`, `@waffle-os/patch`, `@waffle-os/make` | `sed`, `grep`, `find`, `xargs`, `gzip`, `gunzip`, `zcat`, `patch`, `make` (opt-in) | The GNU programs | `MIT AND GPL-3.0-or-later` (plus upstream notices) |
| `@waffle-os/less` | `less` (opt-in) | less with ncurses | `GPL-3.0-or-later` (plus upstream notices) |
| `@waffle-os/util-linux` | `column`, `rev` (opt-in) | util-linux | `GPL-2.0-or-later` (plus upstream notices) |
| `@waffle-os/libarchive` | `unzip` | libarchive `bsdunzip` | `MIT` (plus upstream notices) |
| `@waffle-os/yq`, `@waffle-os/xan` | `yq`, `xan` | yq for YAML, xan for CSV | `MIT`, `GPL-3.0-or-later` (plus upstream notices) |
| `@waffle-os/sqlite3` | `sqlite3` | SQLite | `blessing` (public domain) |
| `@waffle-os/file` | `file` | file with its database | `MIT` (plus upstream notices) |
| `@waffle-os/tree`, `@waffle-os/binutils` | `tree`, `strings` (opt-in) | tree and GNU Binutils | `GPL-2.0-or-later`, `GPL-3.0-or-later` (plus upstream notices) |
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

## Contributing

`bin/setup` gets everything that you need, and `bin/check` runs the checks for your change. [CONTRIBUTING.md](CONTRIBUTING.md) explains both.

## License

The runtime is [MIT](LICENSE). Program packages declare their own licenses. Some of them, such as `@waffle-os/git-wasi` (`GPL-2.0-only`) and `@waffle-os/sed` (`MIT AND GPL-3.0-or-later`), are GPL programs that Waffle runs as processes. Copied or adapted upstream code is documented in [docs/bun-patches.md](docs/bun-patches.md) with third-party notices in [LICENSES/](LICENSES/). Report security issues through [SECURITY.md](SECURITY.md).
