# Build a Rust command with Waffle's standard library

Use the SDK in the kernel checkout for Rust programs that need Unix process,
filesystem or socket calls. A stock `wasm32-wasip1` build can run as an
[ordinary Preview 1 program](../guides/run-a-wasi-program.md). It uses
Rust's WASI standard library and selects different conditional code.

## Select a target

[The target generator](../../tools/rust-sdk/target.ts) derives a JSON
specification from the pinned compiler and checks it against that compiler's
schema. Both specifications set `target_os = "waffle"` and include the
`unix` and `wasm` target families.

| Rust target                     | C sysroot               | Use                                                                                                              |
| ------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `wasm32-unknown-waffle`         | `wasm32-wasip1`         | Single-threaded commands, including [continuation fork](../guides/threads-and-fork.md#resume-both-sides-of-fork) |
| `wasm32-unknown-waffle-threads` | `wasm32-wasip1-threads` | Shared linear memory, atomics and `std::thread`                                                                  |

These are generated target files. Installing a stock target with `rustup`
alone leaves out the Waffle libraries and linker settings.

## Install from the kernel checkout

On Linux, install Bun, rustup, Git, Node, Python 3, GNU coreutils and
util-linux for `flock`. Set `WASI_SDK_PATH` to WASI SDK 35.0 or put its
`bin` directory on `PATH`. Keep Cargo's bin directory on `PATH` too.

Run these commands at the root of a kernel checkout you plan to keep.

```sh
bun install --frozen-lockfile
bun tools/rust-sdk/install-nightly.ts
CARGO_TARGET_DIR=.build/cargo-waffle cargo install --offline --locked --path tools/rust-sdk/cargo-waffle
```

The host tool has no registry dependencies. It remembers the checkout path
so it can start the SDK with Bun. If you move the checkout, reinstall with
`--force` or set `WAFFLE_SDK_ROOT` to the new absolute path.

## Build in your project

Change to the directory containing your Cargo project. The first build needs
network access to fetch missing crates and the pinned Waffle C sysroot.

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
target imports shared memory with a 32 MiB maximum. Both produce raw Wasm.
See [running a program](../guides/run-a-wasi-program.md) and
[preparing a command for fork](../guides/threads-and-fork.md#resume-both-sides-of-fork).

## Dependencies and linking

Cargo creates an ordinary registry lockfile. Use `--locked` to require an
up-to-date lock, `--offline` for cached inputs, or `--frozen` for both.
The SDK builds std with `nightly-2026-09-15` and patched `libc` 0.2.191.
If your dependencies use crates.io `libc`, their active requirements must
allow that version. A command-local Cargo paths override selects the same
binding for the build and preserves the registry checksum in your lockfile.

The [C sysroot](../wasi-libc.md) supplies the implementation. For mixed
builds, [use cc-rs](../../tools/rust-sdk/mixed/build.rs). The SDK sets
target-specific Clang, archiver and C flags and exposes `WAFFLE_C_SYSROOT`.
Host build scripts and procedural macros compile for the host.

The SDK checks each link before Cargo caches it. Verification needs the
Wasm `name` section, so `strip = true` and `strip = "symbols"` strip only
debug information. Cargo's `"debuginfo"` and `"none"` settings work as usual.

## Troubleshooting

- If the Rust compiler or sources are missing, rerun `bun tools/rust-sdk/install-nightly.ts` from the checkout. The SDK uses its pinned compiler even in a project with a toolchain file.
- For a C SDK mismatch, check `VERSION` under `WASI_SDK_PATH`. To use local Waffle C builds, set `WAFFLE_DEV_SYSROOT` to the directory containing the two C target directories.
- For a cold offline build, run the same build online once. Keep the checkout cache on a local filesystem that supports file locks and atomic rename.
- Remove guest linker, CC, AR, CFLAGS and build-std overrides. Clear `RUSTFLAGS`, `CARGO_ENCODED_RUSTFLAGS` and applicable Cargo rustflags, including flags under matching `cfg` tables. The SDK supplies the complete guest flags. Unrelated target settings and Cargo profiles can stay.
- For an incompatible libc pin, update the dependency named in the error and regenerate the lockfile with Cargo.

## Check the installation

From the kernel checkout, [prepare the runtime](../development.md) and
its Wafflify modules, then run the SDK suite.

```sh
rustup target add wasm32-unknown-unknown
bun run prepare:package
bun run test:rust-sdk
```

The suite builds
[external projects](../../tools/rust-sdk/external.test.ts) and runs Unix,
process and pthread commands in Waffle. The runner prepares threaded commands
before starting them. The raw threaded command declares a 32 MiB maximum.
During preparation, Waffle selects a [shared memory pool](../shared-memory.md#size-for-safari)
that allows a small command to grow to 256 MiB. The thread recovery test
requests a stack as large as the pool and then checks that a smaller thread
can still start and join.

The [ABI test](../../tools/rust-sdk/abi.test.ts) compiles C prototypes against
each target's headers. It then runs debug and release commands that compare
constants, function addresses and record layouts. Each command must print
`waffle-libc-abi ok`. Two deliberately broken builds check the diagnostics
for a wrong signal mask size and a missing socket implementation.

The suite reports pending operations separately. The kernel returns
`ENOSYS` for `posix_fallocate`, `memfd_create` and writable shared file
mappings. Sending a file descriptor over a Unix socket with `SCM_RIGHTS`
returns `ENOTSUP`. The test checks that the socket received no data and
continues with the remaining ABI checks.

On Linux, the [parity test](../../tools/rust-sdk/linux-parity.test.ts)
runs the same eight cases natively and in Waffle. It prints known differences
for the filesystem type of `/dev/pts`, queued signals, the origin of the
uptime clock and descriptor limits. It checks the exact output and exit
status in each case. If a difference disappears, the test fails so the
expectation can be removed.
