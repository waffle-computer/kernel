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

## Use the SDK's crate patches

Some crates select their implementation by OS name or treat every Wasm
target as a browser. The SDK supplies patches for `getrandom` 0.2.17, 0.3.4
and 0.4.3 and `filetime` 0.2.29. They select libc's `getentropy` and the
Unix file timestamp calls. See the [source notes](../bun-patches.md#entropy-for-unix-wasm).

Set `sdk` to the absolute path to the kernel checkout. From the root of
your Cargo workspace, stage the patches and update the affected entries in
`Cargo.lock`. This example assumes the project uses all four versions.
Keep only the versions in your lockfile.

```sh
cfg=$(bun "$sdk/tools/rust-sdk/ports.ts")
cargo +nightly-2026-09-15 fetch --locked
for dep in filetime@0.2.29 getrandom@0.2.17 getrandom@0.3.4 getrandom@0.4.3; do
  cargo +nightly-2026-09-15 update --offline --config "$cfg" -p "$dep" --precise "${dep#*@}"
done
cargo +nightly-2026-09-15 build --locked --config "$cfg"
cargo waffle build --locked --config "$cfg"
```

Check the selected packages in `Cargo.lock` for the same `+waffle.` revision
and commit the lockfile. Cargo may list other versions under `[[patch.unused]]`.
If a required patch appears there, check the package specification and
version constraint before building. Pass the same `--config` to host and guest Cargo
commands. Each checkout stages its own sources without editing the registry
cache. Once the inputs are cached, use `ports.ts --offline` and build with
`--frozen`.

## Troubleshooting

- If the Rust compiler or sources are missing, rerun `bun tools/rust-sdk/install-nightly.ts` from the checkout. The SDK uses its pinned compiler even in a project with a toolchain file.
- For a C SDK mismatch, check `VERSION` under `WASI_SDK_PATH`. To use local Waffle C builds, set `WAFFLE_DEV_SYSROOT` to the directory containing the two C target directories.
- For a cold offline build, run the same build online once. Keep the checkout cache on a local filesystem that supports file locks and atomic rename.
- Remove guest linker, CC, AR, CFLAGS and build-std overrides. Clear `RUSTFLAGS`, `CARGO_ENCODED_RUSTFLAGS` and applicable Cargo rustflags, including flags under matching `cfg` tables. The SDK supplies the complete guest flags. Unrelated target settings and Cargo profiles can stay.
- For an incompatible libc pin, update the dependency named in the error and regenerate the lockfile with Cargo.

Run `bun run test:rust-sdk` from the checkout to check both targets and build the
[external projects](../../tools/rust-sdk/external.test.ts). It runs the commands in the runtime,
except for two kinds. The kernel can't start commands with threads yet unless their build has prepared
them, and it has no `posix_fallocate`, which the test of the C interface needs. Of those it checks only
that the runtime has every import they ask for.
