# Waffle documentation

[Run a WASI command in a browser tab](getting-started.md) to see how a page installs a program,
starts a command and reads its output. [Waffle OS](https://github.com/waffle-computer/os)
adds a workspace and shell on top of the kernel.

## Start here

- [How Waffle works](concepts.md) explains what the page owns and what a guest can access.
- [Release status](status.md) lists what runtime @@RUNTIME@@ supports, and its known limits.
- [Troubleshooting](troubleshooting.md) covers startup, storage and command failures.

## Embed the kernel

- [Bundle the app and recover from asset failures](guides/bundlers.md)
- [Persist files across reloads](guides/persist-the-filesystem.md) and [share a workspace between tabs](storage.md)
- [Choose programs](programs.md), [install a package](guides/install-program-packages.md) and [configure loading and sessions](guides/configure-program-loading.md)
- [Run an installed command](guides/run-an-installed-command.md) or [bring a WASI module](guides/run-a-wasi-program.md)
- [Give a program JavaScript of its own](guides/program-adapters.md)
- [Join a program with its libraries](guides/link-libraries.md)
- [Run on Node or Bun](guides/node-host.md)
- [Attach a terminal](guides/terminals.md) or [present pixels and WebGPU frames](guides/display-and-gpu.md)
- [Show a terminal in another tab](guides/runtime-views.md)
- [Run threads and fork child processes](guides/threads-and-fork.md)
- [File sharing limits](guides/shared-memory-files.md)
- [Preview a guest HTTP server](preview.md)

## Build guest programs

- [Build C programs](wasi-libc.md) or [compile C++20 with CMake](cpp.md)
- [Build a Go command](../tools/go-sdk/README.md) with its file rights
- [Build a Rust command](sdk/rust.md) or [link a static Wayland client](sdk/wayland.md)

## Reference

- [Runtime, program and sysroot compatibility](reference/compatibility.md)
- [Process and device files under `/proc` and `/dev`](reference/procfs-devfs.md)
- [Filesystem](vfs.md), [watches](vfs.md#watches) and [permissions](permissions.md)
- [Processes, signals and terminals](processes.md), [process observation](process-observation.md) and [runtime startup](runtime-startup.md)
- [Unix stream sockets](unix-sockets.md), [networking](network.md) and [name lookup](network-lookup.md)
- [Shared-memory reservations](shared-memory.md), [limits on sharing](memory-groups.md) and [dynamic linking](linking.md)
- [Host ABI](host-abi.md) and [guest imports](host-abi.md#import-index)

## Contribute

- [Set up, check a change and open a pull request](../CONTRIBUTING.md)
- [Development](development.md), [quality gates](quality.md), [maintainable code](maintainable-code.md) and [benchmarks](benchmarks/)
- [Architecture](architecture.md), [module owners](architecture/owners.md) and [private authority](private-authority.md)
- [Inspect and prepare WebAssembly with Wafflify](contributor/wafflify.md)
- [Program builds](contributor/program-builds.md), [release process](program-release.md) and [source provenance](bun-patches.md)

## Decisions

- [Architecture Decision Records (ADRs)](adr/):
  - [001. Exact-commit Git pins, superseded](adr/001-install-as-an-exact-commit-git-dependency.md)
  - [002. The page owns one runtime and guests borrow capabilities](adr/002-page-owns-one-runtime.md)
  - [003. Select filesystem guarantees, not storage backends](adr/003-select-filesystem-guarantees-not-backends.md) (superseded)
  - [004. Load the process service on first spawn, superseded](adr/004-load-the-process-service-on-first-spawn.md)
  - [005. Run the loopback network in TypeScript, superseded](adr/005-typescript-loopback-network.md)
  - [006. Outbound TCP through an injected connector](adr/006-outbound-tcp-through-an-injected-connector.md)
  - [007. Native relay server](adr/007-native-relay-server.md)
  - [008. Guest UDP and DNS through the relay](adr/008-guest-udp-and-dns-through-the-relay.md)
  - [009. Rust for WebAssembly tooling](adr/009-rust-for-wasm-tooling.md)
  - [010. Distribute the runtime and programs separately](adr/010-package-distribution.md)
  - [011. Store persistent workspaces in OPFS](adr/011-opfs-workspaces.md)
  - [012. Build Waffle commands in the caller's Cargo project](adr/012-cargo-waffle-cli.md)
  - [013. Workspace presence and parking](adr/013-workspace-presence-and-parking.md)
  - [014. Rust for the kernel's core](adr/014-rust-for-the-kernel-core.md)
