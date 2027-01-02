# Build a Rust command with Waffle's standard library

Use this SDK for Rust programs that need Unix process, filesystem or socket
calls. Install it from the `@waffle-os/runtime` package or from a kernel
checkout. A stock `wasm32-wasip1` build can run as an
[ordinary Preview 1 program](../guides/run-a-wasi-program.md). It uses
Rust's WASI standard library and selects different conditional code.

## Select a target

[The target generator](../../tools/rust-sdk/target.ts) derives a JSON
specification from the pinned compiler and checks it against that compiler's
schema. Both specifications set `target_os = "waffle"` and include the
`unix` and `wasm` target families.

| Rust target                     | C sysroot               | Use                                             |
| ------------------------------- | ----------------------- | ----------------------------------------------- |
| `wasm32-unknown-waffle`         | `wasm32-wasip1`         | Single-threaded commands                        |
| `wasm32-unknown-waffle-threads` | `wasm32-wasip1-threads` | Shared linear memory, atomics and `std::thread` |

`libc::fork`, `forkpty` and `daemon` work on both targets. A command that forks
must be [prepared](../guides/threads-and-fork.md#resume-both-sides-of-fork).
On the threads target the child has only the thread that called `fork`. As on
Linux, another thread may have held a lock at that moment, so a child of a
program with several threads should only make calls that are safe in a signal
handler until `exec` or `_exit`.

These are generated target files. Installing a stock target with `rustup`
alone leaves out the Waffle libraries and linker settings.

## Install the SDK

On Linux, install Bun, rustup, Git, Node, Python 3, GNU coreutils and
util-linux for `flock`. Set `WASI_SDK_PATH` to WASI SDK 35.0 or put its
`bin` directory on `PATH`. Keep Cargo's bin directory on `PATH` too.

### From the runtime package

The SDK is part of `@waffle-os/runtime`, so the version in your lockfile
selects it. Adding the package builds nothing. Install the SDK with a call
from a script in your project.

```ts
import { installRustSdk } from "@waffle-os/runtime/tooling"

const { root } = await installRustSdk({ directory: ".cache/rust-sdk" })
console.log(root)
```

Save it as `rust-sdk.ts` and put the SDK's `bin` directory on `PATH`.

```sh
sdk=$(bun rust-sdk.ts)
export PATH="$sdk/bin:$PATH"
```

`installRustSdk` works in Bun and Node and returns three values.

| Value      | Meaning                                             |
| ---------- | --------------------------------------------------- |
| `root`     | The installed SDK, laid out like a kernel checkout. |
| `bin`      | The directory with `cargo-waffle`.                  |
| `revision` | The SHA-256 of the packaged SDK.                    |

The first call unpacks the SDK, compiles `cargo-waffle` and installs the
pinned nightly with rust-src and Clippy if rustup doesn't have it. Pass
`offline: true` to fail instead of downloading the compiler. Pass `signal`
to stop an installation. The call then removes its unfinished files and
throws the signal's reason. Messages go to standard error.

Later calls compare the installed files with the package and return the
same directory. A call fails if a packaged file is changed or missing, or if
`tools`, `packages` or `node_modules` below `root` has a file the package
doesn't. The error names the directory to remove. Other files in `root`,
`.build` and `bin` aren't compared. A runtime version with another SDK
gets its own directory, so nothing it stages mixes with the old one. Remove
the old directory when no build uses it.

The SDK keeps its Rust library, C sysroots and patched crates in `.build`
below `root`. Choose a `directory` outside `node_modules`. The installer
never writes to the runtime package.

The installed `cargo-waffle` uses only the SDK it was installed with and
ignores `WAFFLE_SDK_ROOT`. If files of that SDK are missing, it fails. To
work on a checkout's SDK, use the command installed from that checkout.

### From a kernel checkout

Run these commands at the root of a kernel checkout you plan to keep.

```sh
bun install --frozen-lockfile
bun tools/rust-sdk/install-nightly.ts
CARGO_TARGET_DIR=.build/cargo-waffle cargo install --offline --locked --path tools/rust-sdk/cargo-waffle
```

The installer adds rust-src and Clippy to the pinned nightly.
The host tool has no registry dependencies. It remembers the checkout path
so it can start the SDK with Bun. If you move the checkout, reinstall with
`--force` or set `WAFFLE_SDK_ROOT` to the new absolute path.

## Build in your project

Change to the directory containing your Cargo project. The first build needs
network access to fetch missing crates and the pinned Waffle C sysroot.
If rustup has no default toolchain, write `cargo +nightly-2026-09-15 waffle`
instead of `cargo waffle`.

```sh
cargo waffle build --release

# For shared memory and std::thread
cargo waffle build --release --target wasm32-unknown-waffle-threads
```

Look for `target/wasm32-unknown-waffle/release/<bin>.wasm` or
`target/wasm32-unknown-waffle-threads/release/<bin>.wasm`. Omit `--release`
for a debug build. Cargo handles `--manifest-path`, `--target-dir`, profiles,
workspace members, features and examples. The SDK prints each verified path
on stderr, including fresh outputs. Library-only builds can finish without
a command. Use `--message-format=json` for Cargo events on stdout.

The private target defines memory with a 256 MiB maximum. The threaded
target imports shared memory with a 32 MiB maximum. Both start with a
1 MiB main stack and produce raw Wasm.
To prepare the threaded output at build time, use [Wafflify](../contributor/wafflify.md)
using `--profile supervised-thread` and install it with its receipt.
See [running a program](../guides/run-a-wasi-program.md) and
[preparing a command for fork](../guides/threads-and-fork.md#resume-both-sides-of-fork).

## Set the private memory and stack limits

This command allows growth up to 1 GiB and gives the main thread an 8 MiB stack.

```sh
cargo waffle build --release --max-memory 1073741824 --stack-size 8388608
```

Both options take positive decimal byte counts. Use a multiple of 65,536 for
`--max-memory`, up to 4 GiB, and a multiple of 16 for `--stack-size`. Leave
room for static data above the stack. The maximum limits growth. It doesn't
reserve a heap of that size or guarantee that the runtime can supply it.

Pass each option at most once. The SDK rejects both on the threads target
and rejects competing linker arguments from build scripts. It checks the
private memory declaration and initial stack pointer even when Cargo reuses
the command.

## Dependencies and linking

Cargo creates an ordinary registry lockfile. Use `--locked` to require an
up-to-date lock, `--offline` for cached inputs, or `--frozen` for both.
The SDK builds std with `nightly-2026-09-15` and patched `libc` 0.2.191.
If your dependencies use crates.io `libc`, their active requirements must
allow that version. A command-local Cargo paths override selects the same
binding for the build and preserves the registry checksum in your lockfile.

On Waffle, `libc::stat` has the flat time fields that programs read on Linux:
`st_atime`, `st_mtime` and `st_ctime` in seconds, and `st_atime_nsec`,
`st_mtime_nsec` and `st_ctime_nsec` for the rest. The crate's WASI targets
nest them instead, as `st_mtim.tv_sec` and `st_mtim.tv_nsec`. With std,
`std::os::unix::fs::MetadataExt` returns the same values from `mtime()` and
`mtime_nsec()`.

The [C sysroot](../wasi-libc.md) supplies the implementation. For mixed
builds, [use cc-rs](../../tools/rust-sdk/mixed/build.rs). The SDK sets
target-specific Clang, archiver and C flags and exposes `WAFFLE_C_SYSROOT`.
Host build scripts and procedural macros compile for the host.

### Link a C++ library

Add `--cpp` when a guest dependency uses C++. The SDK installs the matching
C++ headers and libraries, sets the guest compiler to Clang++ and disables
C++ exceptions. Wasm exception handling stays enabled for `setjmp` and
`longjmp`. A [cc-rs build script](../../tools/rust-sdk/cpp/build.rs) can use
`.cpp(true)` to build its own archive.

```sh
cargo waffle build --cpp --max-memory 1073741824 --stack-size 8388608
```

Let the SDK supply libc++, libc++abi and the process clock archive at the
final link. A guest build script that asks Cargo to bundle these libraries
can mix two runtimes. The SDK checks build-script output and the link map.
Host dependencies retain their own C++ runtime.

Use `HOST_CFLAGS` and `HOST_CXXFLAGS` for flags that apply only to host
builds. The SDK rejects unqualified and `TARGET_` forms of `CFLAGS`,
`CXXFLAGS`, `ARFLAGS` and `RANLIBFLAGS` because cc-rs adds those flags to
the guest build as well. Unset `CPATH`, `C_INCLUDE_PATH` and
`CPLUS_INCLUDE_PATH` in the shell and remove them from Cargo configuration.
Cargo can turn an empty relative value into a project directory that Clang
searches before the SDK headers. Add project headers to the
library that needs them with `cc::Build::include` or `target_include_directories`.

### Build a native archive before Cargo runs

Run `cargo waffle config` in the project with the same options as the build.
It prepares the SDK and prints JSON without compiling a command. The output
includes the Rust target specification, C target, sysroot and its source,
tool paths, compiler argument arrays and a local SDK cache identity. Use
that identity to invalidate prebuilt archives when the SDK settings change.
Track the library's own sources and options separately.

With `--cpp`, pass the `cmake` array to CMake 3.31 or later as separate
arguments. For example, from a Cargo project with a static library in
`native/`, run the following in Bash.

```sh
options=(--cpp --max-memory 1073741824 --stack-size 8388608)
cargo waffle config "${options[@]}" > sdk.json
python3 -c 'import json, subprocess
sdk = json.load(open("sdk.json"))
subprocess.run(["cmake", "-S", "native", "-B", "out"] + sdk["cmake"], check=True)'
cmake --build out
cargo waffle build "${options[@]}"
```

Have `build.rs` point Cargo at the archive in `out/`. The
[external prebuild test](../../tools/rust-sdk/prebuild.ts) shows both steps.

### Verify the output

The SDK checks each link before Cargo caches it. Verification needs the
Wasm `name` section, so `strip = true` and `strip = "symbols"` strip only
debug information. Cargo's `"debuginfo"` and `"none"` settings work as usual.

## Start other programs

`std::process::Command` starts most commands with one kernel call, which
copies no memory. That covers arguments, the environment, the directory,
redirected files, `process_group` and `setsid`.

To `spawn` a command with a [`pre_exec`](https://doc.rust-lang.org/std/os/unix/process/trait.CommandExt.html#tymethod.pre_exec)
closure, build for `wasm32-unknown-waffle-threads`. The child gets a copy of
the program's memory, runs the closures there and then starts the other
program. A program that names `pre_exec` can't be
[merged with libraries](../guides/link-libraries.md) on that target, because
the linker refuses it. The closures can
call `libc::setsid`, take a terminal, change or close descriptors and return
an error, which `spawn` then reports. What they write to memory stays in the
child, except in files that the program has mapped as shared. The rules of Rust's documentation apply: another thread may hold a lock
that the closure wants. The [test
program](../../tools/rust-sdk/process/src/bin/closures.rs) has these cases and
prints the same text on Linux.

Two things differ from Linux:

- **A thread that computes delays the start.** The copy begins when each
  other thread has made its next kernel call or reached its next checkpoint
  in a loop. Then all of them stand still until the copy is done.
  Waffle adds checkpoints to loops and supervises atomic waits when it
  loads an unprepared program with shared memory. If you
  [prepare it](../contributor/wafflify.md) at build time, use
  `--profile supervised-thread`. The default profile rejects programs
  that contain atomic waits.
- **The copy costs time and memory.** Waffle copies the whole memory of the
  program at once, where Linux copies only pages that somebody writes to.
  Until the other program starts, the child needs as much memory as its
  parent, and `spawn` fails with `ENOMEM` if there is no room.

`spawn` also fails where the C library can't copy the program:

- `EAGAIN` when there is no room for another process, or when for about a
  second another thread keeps the C library's list of open files or its
  `syslog` lock, for example in a flush that blocks, changes or syncs a shared
  mapping, or is in `mremap`. Waits for other locks, and for copies that other
  threads make, have no limit.
- `ENOSYS` in a signal handler.
- `EDEADLK` in a `pthread_atfork` handler that runs before the copy. The
  handlers run as they do for `fork`.

Prefer commands without a closure if you start them often. `process_group`
and `setsid` on the command replace the closures that people write most.

`exec` runs closures in the calling process on both targets and copies
nothing. These requests fail with `ErrorKind::Unsupported`:

- `spawn` with a closure on `wasm32-unknown-waffle`
- `uid`, `gid`, `groups` and `chroot` on either target

## Use the SDK's crate patches

Some crates select their implementation by OS name or treat every Wasm
target as a browser. The SDK supplies patches for these versions. The
source notes list each change.

| Crate                              | On Waffle it uses                                                           |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `getrandom` 0.2.17, 0.3.4 or 0.4.3 | [libc's `getentropy`](../bun-patches.md#entropy-for-unix-wasm)              |
| `filetime` 0.2.29                  | [Unix file timestamp calls](../bun-patches.md#unix-file-timestamps)         |
| `errno` 0.2.8 or 0.3.14            | [libc's `__errno_location`](../bun-patches.md#errno-for-unix-wasm)          |
| `rustix` 1.1.4                     | [its libc backend and Waffle's constants](../bun-patches.md#rustix-on-libc) |
| `backtrace` 0.3.76                 | [its empty backend, without frames](../bun-patches.md#empty-backtraces)     |
| `mio` 1.2.6                        | [`epoll` and an `eventfd` waker](../bun-patches.md#mio-on-epoll)            |
| `socket2` 0.6.7                    | [Waffle's socket calls and options](../bun-patches.md#socket2-on-waffle)    |
| `tokio` 1.55.1                     | [its Unix implementation](../bun-patches.md#tokio-on-waffle)                |
| `chrono` 0.4.46                    | [the Unix clock and local time zone](../bun-patches.md#chrono-on-unix)      |
| `nix` 0.32.0                       | [Waffle's Unix calls and error numbers](../bun-patches.md#nix-on-waffle)    |
| `num_cpus` 1.17.0                  | [the number of processors](../bun-patches.md#num_cpus-on-waffle)            |
| `walkdir` 3.1.1                    | [Unix directory entries](../bun-patches.md#walkdir-on-waffle)               |

Set `sdk` to the `root` that `installRustSdk` returned, or to the absolute
path of the kernel checkout. From the root of
your Cargo workspace, stage the patches and update the affected entries in
`Cargo.lock`. Keep only the versions in your lockfile.

```sh
cfg=$(bun "$sdk/tools/rust-sdk/ports.ts")
cargo +nightly-2026-09-15 fetch --locked
for dep in backtrace@0.3.76 chrono@0.4.46 errno@0.2.8 errno@0.3.14 filetime@0.2.29 getrandom@0.2.17 getrandom@0.3.4 getrandom@0.4.3 mio@1.2.6 nix@0.32.0 num_cpus@1.17.0 rustix@1.1.4 socket2@0.6.7 tokio@1.55.1 walkdir@3.1.1; do
  cargo +nightly-2026-09-15 update --offline --config "$cfg" -p "$dep" --precise "${dep#*@}"
done
cargo +nightly-2026-09-15 build --locked --config "$cfg"
cargo waffle build --locked --config "$cfg"
```

Check the selected packages in `Cargo.lock` for the same `+waffle.` revision
and commit the lockfile. Cargo may list other versions under `[[patch.unused]]`.
If a required patch appears there, check the package specification and
version constraint before building. Pass the same `--config` to host and guest Cargo
commands. Each installation stages its own sources without editing the registry
cache. Once the inputs are cached, use `ports.ts --offline` and build with
`--frozen`.

### Set the local time zone

With its default features, `chrono` reads the clock through Rust's
`SystemTime`. `Local` reads the guest's `TZ` or, when unset, `/etc/localtime`.
Use a POSIX rule such as `TZ=NPT-5:45` or install the named zone's file under
`/usr/share/zoneinfo` in the guest. If the zone can't be read, Chrono falls
back to UTC. The browser's time zone doesn't enter the calculation.

### How many threads to start

On the threads target, `std::thread::available_parallelism()`, `num_cpus` and
`sysconf(_SC_NPROCESSORS_ONLN)` report the processors that the browser shows,
16 at most. `rayon` and tokio's multi-threaded runtime start that many workers
by default. On the private target, which has no threads, Rust's function and
`num_cpus` report 1.

A process can have 128 threads beside its first. Memory ends sooner: by default,
each Rust thread takes 1 MiB for its stack, and the whole program has 32 MiB. Sixteen
workers leave less than half of that for data, and two such pools don't fit. A
program that needs more memory or uses both crates should set smaller pools with
`ThreadPoolBuilder::num_threads` and `Builder::worker_threads`. Leave room for
the threads that tokio adds for files and names, which
`Builder::max_blocking_threads` limits.

### Map files

`memmap2` works on both targets, but only the threads target can share a file.
There `Mmap` and `MmapMut` see what other processes write, and `MmapMut::map_mut`
changes the file. Files of `memfd_create` and `shm_open` can be mapped too, and sent
to another process over a Unix socket.

If a program that calls `mmap` fails with `Exec format error`, it may import
[a refused mapping call](../reference/compatibility.md#programs-with-a-refused-mapping-call).

On the private target:

- `Mmap::map` gives a copy of the file from the time of the call. Later writes, also
  your own, don't show in it. Map the file again to see them.
- `Mmap::make_mut` and `MmapMut::map_mut` fail with `ENOTSUP`.
- `MmapMut::map_anon` and `MmapOptions::map_copy` work as on Linux.

An offset into the file has to be a multiple of 64 KiB for `libc::mmap`. `memmap2`
takes care of that. See [file sharing limits](../guides/shared-memory-files.md).

### What nix supports

The SDK tests `nix` with `dir`, `env`, `event`, `feature`, `fs`, `hostname`,
`inotify`, `ioctl`, `mman`, `poll`, `process`, `pthread`, `resource`, `signal`,
`term`, `time`, `uio` and `user` on both targets. `pthread_kill` is available
only on the threads target.

Some of these features have less than on Linux, because Waffle, its C
library or the `libc` crate lacks the rest:

| Feature    | What is missing                                                                                             |
| ---------- | ----------------------------------------------------------------------------------------------------------- |
| `fs`       | `O_ASYNC`, `O_NDELAY` and `chroot`                                                                          |
| `hostname` | `sethostname`                                                                                               |
| `mman`     | `MAP_NORESERVE`, `MADV_FREE`, `mlockall`, `munlockall` and `mremap`. `mlock` and `munlock` return `ENOSYS`. |
| `poll`     | `POLLRDBAND` and `POLLWRBAND`                                                                               |
| `resource` | `getrusage`                                                                                                 |
| `time`     | `clock_settime`, `timerfd` and CPU clocks                                                                   |

Features for what Waffle lacks, such as `acct`, `mqueue`, `ptrace` and `syslog`,
compile but add nothing.

The `socket` and `net` features don't compile. They require socket types and flags such as
`SOCK_RAW` and `MSG_OOB` that Waffle lacks. The C library also lacks
`if_nametoindex` and the link-layer address types, so `if-addrs` 0.16.0 doesn't build. Use
`libc::getifaddrs` to list the guest's loopback addresses.

### What rustix supports

The SDK tests the `fs`, `pipe`, `pty`, `stdio` and `termios` features of
`rustix` 1.1.4. That covers an unmodified `tempfile` 3.27. `param`, `rand`
and `shm` also compile. The `event`, `mm`, `net`, `process`, `system`,
`thread` and `time` features don't compile yet because they name constants
or functions that the `libc` crate doesn't have for Waffle.

These calls behave differently from Linux:

- `fallocate` takes no flags, because it calls `posix_fallocate`.
- `renameat_with` isn't available. `tempfile`'s `persist_noclobber` makes a hard link and then removes the temporary name.
- `ioctl_fionread` reports 0 for a regular file. It counts the waiting bytes in a pipe.
- `statx`, `copy_file_range`, `sendfile` and extended attributes aren't available.

Error numbers differ from Linux too. Compare with names such as
`Errno::NOENT`.

### Use tokio

`tokio` 1.55.1 works with its `net`, `process`, `signal`, `io-util`, `time`,
`sync` and `macros` features on both targets, without `tokio_unstable`.
These need threads, so build for `wasm32-unknown-waffle-threads`:

- `rt-multi-thread`. The private target refuses it at compile time.
- `fs`, `io-std`, `spawn_blocking` and connecting to a name such as `localhost:80`, because they use `tokio`'s blocking threads. They compile on the private target. There most of these calls panic, which ends the program, and writes to `tokio`'s standard output, standard error and `File` return an error. Use `std` for files and standard streams there, and connect to a numeric address.

`#[tokio::main]` starts worker threads when `rt-multi-thread` is on. Use
`#[tokio::main(flavor = "current_thread")]` on the private target.

The loop above selects packages that your lockfile already has at the patched
version. Move another version of `tokio`, `mio` or `socket2` there first:

```sh
cargo +nightly-2026-09-15 update -p tokio --precise 1.55.1
```

If a requirement such as `~1.51` holds `tokio` back, change it in
`Cargo.toml` before that.

TCP listeners and clients, UDP between programs on [the same runtime's
network](../network.md) and Unix stream sockets behave as on Linux.
`UnixDatagram` compiles, but the kernel refuses to create one with `ENOTSUP`.
The kernel also doesn't know these socket options, and setting them through `tokio` or
`socket2` returns `ENOPROTOOPT`:

- `SO_REUSEPORT`
- the keepalive time, interval and retry count. Turning keepalive on and off works.
- the time to live, the type of service and the IPv6 traffic class
- multicast groups and loops

A server that treats these as optional keeps running. The C library has no
numbers for raw sockets, sequenced packets, ICMPv6 and out-of-band data, so
`socket2` leaves out `Type::RAW`, `Type::SEQPACKET`, `Protocol::ICMPV6`,
`send_out_of_band` and `recv_out_of_band`. A socket with `Protocol::ICMPV4`
is refused with `EPROTONOSUPPORT`. [The socket ABI](../host-abi.md#socket-options) lists every
option the kernel has.

`tokio::signal` receives [signals 1 to 31](../processes.md#signals-and-cooperative-interruption).
It accepts a real-time signal too, but the kernel never delivers one, and `raise` fails with `ENOSYS`.

## Inspect dependencies and lint the guest

Use the same target, package and feature selection as the build. For a
project with a lockfile, run these commands from its workspace.

```sh
cargo waffle tree --locked -e normal,build
cargo waffle clippy --locked -- -D warnings
```

`tree` resolves dependencies for the Waffle target without installing a C
sysroot. Omit `-e normal,build` to include development dependencies.
`clippy` uses the SDK's Rust library and guest compiler settings. Pass
`--cpp` when the guest needs C++ headers. Run `cargo clippy` separately to
lint code selected only on the host. Only `cargo waffle build` verifies
executable output.

## Resolve a host name

Use `std::net::ToSocketAddrs` for ordinary lookups. The runtime needs a
DNS route for external names. Resolving a name grants no connection rights
to the returned addresses. The [socket example](../../tools/rust-sdk/unix/src/bin/sockets.rs)
also runs on loopback. For explicit IPv4-mapped IPv6 results, see the
[`getaddrinfo` probe](../../tools/rust-sdk/abi/src/sockets.rs).

## Start a child in its own group or session

`std::process::Command` sets both with `process_group` and, on nightly with
the `process_setsid` feature, `setsid`. In a new group or session the
child's PID becomes the group ID, and the session ID for `setsid`.

The [command test](../../tools/rust-sdk/process/src/bin/commands.rs) shows each
case with its answer on Linux. For a command with a closure, see
[Start other programs](#start-other-programs).

With `libc::posix_spawn`, set `POSIX_SPAWN_SETSID`, or `POSIX_SPAWN_SETPGROUP`
with a group ID of zero, through `posix_spawnattr_setflags`. The
[spawn example](../../tools/rust-sdk/process/src/spawn.rs) also sets the
child's signal mask, swaps two descriptors and closes the higher ones
with `posix_spawn_file_actions_addclosefrom_np`.

## Watch a directory

Use `libc::inotify_init1` with `libc::IN_CLOEXEC | libc::IN_NONBLOCK` to
open a nonblocking watch descriptor. A relative path passed to
`libc::inotify_add_watch` uses the working directory at registration.
Changing directories afterward leaves the watch in place.

Read whole events from the descriptor. Each `libc::inotify_event` header
is followed by `len` bytes of name and padding. Match `IN_MOVED_FROM` and
`IN_MOVED_TO` by their cookie, even across reads. The
[watch test](../../tools/rust-sdk/abi/src/events.rs) shows registration,
rename and removal.

## Troubleshooting

- If the Rust compiler or sources are missing, run `bun "$sdk/tools/rust-sdk/install-nightly.ts"`. The SDK uses its pinned compiler even in a project with a toolchain file.
- For a C SDK mismatch, check `VERSION` under `WASI_SDK_PATH`. To use local Waffle C builds, set `WAFFLE_DEV_SYSROOT` to the directory containing the two C target directories.
- For a cold offline build, run the same build online once. Keep the SDK on a local filesystem that supports file locks and atomic rename.
- To build offline from archived crates, name a [local registry](https://doc.rust-lang.org/cargo/reference/source-replacement.html#local-registry-sources) as the replacement for `crates-io` in `$CARGO_HOME/config.toml`. It needs the crates of four lockfiles: the program's, the SDK's `tools/rust-sdk/libc-source/Cargo.lock` and `tools/rust-sdk/ports/Cargo.lock`, and `lib/rustlib/src/rust/library/Cargo.lock` in the pinned nightly. For its own crates, the SDK reads only that config and only with `--offline` or `--frozen`.
- Remove guest linker, CC, CXX, AR, RANLIB, CFLAGS, CXXFLAGS, CXXSTDLIB and build-std overrides. Clear `RUSTFLAGS`, `CARGO_ENCODED_RUSTFLAGS` and applicable Cargo rustflags, including flags under matching `cfg` tables. The SDK supplies the complete guest flags. Unrelated target settings and Cargo profiles can stay.
- For an incompatible libc pin, update the dependency named in the error and regenerate the lockfile with Cargo.

## Check the installation

Install CMake 3.31 or later. From the kernel checkout, [prepare the runtime](../development.md) and
its Wafflify modules, then run the SDK suite.

```sh
rustup target add wasm32-unknown-unknown
bun run prepare:package
bun run test:rust-sdk
```

The [package test](../../tools/rust-sdk/package.test.ts) installs the SDK from
a packed runtime and compares it with the checkout. The suite builds
[external projects](../../tools/rust-sdk/external.test.ts) and runs Unix,
process and pthread commands in Waffle. The runner prepares threaded commands
before starting them. The raw threaded command declares a 32 MiB maximum.
During preparation, Waffle selects a [shared memory pool](../shared-memory.md#size-for-safari)
that allows a small command to grow to 256 MiB. The thread recovery test
requests a stack as large as the pool and then checks that a smaller thread
can still start and join.
The kernel has
[separate tests for unprepared threads](../../packages/waffle/tests/kernel/worker/threads.test.ts).

The [ABI test](../../tools/rust-sdk/abi.test.ts) compiles C prototypes against
each target's headers. It then runs debug and release commands that compare
constants, function addresses, record layouts and lock initializers. Each
command must print `waffle-libc-abi ok`. Deliberately broken builds check the
diagnostics for a wrong signal mask size, a wrong lock initializer, wrong
prototypes and a missing socket implementation.

It also runs `posix_fallocate`, `memfd_create` with seals and a shared mapping,
and sends a pipe over a Unix socket with `SCM_RIGHTS`. On the private target a
writable shared mapping fails with `ENOTSUP`.

The [lock test](../../tools/rust-sdk/locks.test.ts) runs its programs on
Linux, on both targets and in both profiles. Mutexes, condition variables, fork
handlers and parking_lot_core must answer the same in each. Thread signals and
a fork in a thread run on Linux and on the threads target.

The [call test](../../tools/rust-sdk/calls.test.ts) does the same for the
environment, calendar times, user and group IDs, priorities and timers.
It also checks the calls that Waffle refuses.

The [standard library test](../../tools/rust-sdk/standard.test.ts) looks up
canonical and reverse names in `/etc/hosts` and DNS on both targets. It also
lists the network interfaces. `getifaddrs` returns only the loopback addresses.

The [tempfile test](../../tools/rust-sdk/tempfile.test.ts) and the
[pager test](../../tools/rust-sdk/pager.test.ts) build published crates with
the SDK's patches and run them on Linux and in Waffle. The pager test
forks on both targets.

On Linux, the [parity test](../../tools/rust-sdk/linux-parity.test.ts)
runs the same eight cases natively and in Waffle. It prints known differences
for the filesystem type of `/dev/pts`, queued signals, the origin of the
uptime clock and descriptor limits. It checks the exact output and exit
status in each case. If a difference disappears, the test fails so the
expectation can be removed.
