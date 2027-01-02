# 012. Build Waffle commands in the caller's Cargo project

Accepted.

## Context

The Rust fixtures used separate Cargo invocations for std, mixed C and ABI checks.
A shared link map forced serial builds. Inferring the output from a binary name and
profile missed examples and custom output directories.

## Decision

Install a Linux Cargo subcommand from a persistent kernel checkout or from the
runtime package. The
[host crate](../../tools/rust-sdk/cargo-waffle/) uses only Rust's standard library.
As `cargo-waffle` it starts Bun in the caller's directory. As `waffle-clang` it
preserves symbol names and checks one link map before Cargo can cache the result.
Neither binary ships with the runtime.

The runtime package carries the SDK's sources as
`tooling/program/rust-sdk.tar.gz`. Preparation packs it from the
[inventory](../../packages/waffle/tooling/program-tools-package.ts) and fails
when a patch, a port or an imported module is missing there. The archive is laid
out like the repository, so an installed SDK and a checkout run the same files.
It bundles Ajv, which checks the target specifications, into one file. A
consumer's lockfile already pins the package's digest, so the SDK has no
release, version or download of its own.

`installRustSdk` in `@waffle-os/runtime/tooling` is the only thing that unpacks
it. It publishes one directory for each archive digest with the same lock,
receipt and rename as the other stages, and compiles the host crate there.
A Cargo feature set by that build ties `cargo-waffle` to the SDK around it, with
no override and no other SDK to fall back to. Without the feature it uses
`WAFFLE_SDK_ROOT` or the checkout it was compiled in. Everything the SDK stages
stays below the installed directory, so a new revision starts without old stages.

The [SDK](../sdk/rust.md) owns the compiler, target specifications, C tools,
link arguments and guest checks. Cargo owns package selection, locks, incremental
outputs and artifact paths. The SDK checks active libc requirements in the guest
and host dependency graphs before applying a command-local paths override.
An incompatible pin fails the build. The same engine builds the core-only ABI
and mixed probes and the std commands.

A digest identifies a patched compiler and both targets. It has no path of the toolchain and not
the operating system that Cargo reports: it names the folder, and that name reaches a program's
symbols. So toolchains in different places share a folder. It has copies of the compiler files that
rustup lists and no link to a toolchain. A separate digest
identifies an executable linker copy by compiler stage, host binary, C inputs
and recipe. The linker gets the SDK's link arguments from the environment. In Cargo's
Rust flags their absolute paths would enter every crate's file name, and LTO orders modules
by that name. The staged crates are path dependencies, and their paths still enter their names:
absolute, or relative to the program's workspace when the SDK is inside it. Each writer holds a local file lock, validates its temporary directory,
writes the receipt last and renames the directory before releasing the lock.
Builds share immutable inputs and need no lock during project compilation.

## Threat model and non-goals

Trust the checkout or the verified package, the tools, the project and the
local cache owner. Detect conflicting
configuration, incomplete installs, interrupted writers, incorrect links and
invalid or stale commands. Build scripts and procedural macros have the caller's
permissions. The cache requires local flock and atomic rename. Hostile writers,
network filesystems, hosts other than Linux, reactors and custom entry points are outside this contract.
The output is raw command Wasm. Runtime admission and fork preparation stay separate.

## Prior art

[cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild/tree/7d2558f)
scopes C tools to a target. [cargo-wasi](https://github.com/bytecodealliance/cargo-wasi/tree/9cc744b)
uses Cargo diagnostics and caches tool inputs.
[cargo-component](https://github.com/bytecodealliance/cargo-component/tree/1495f61)
handles both invocation forms and reads Cargo events.
[wasm-pack](https://github.com/wasm-bindgen/wasm-pack/tree/c262c33)
lets Cargo locate artifacts. Waffle uses these conventions with its own
target generator, patched std and C sysroot. Cargo already provides configuration,
dependency resolution and JSON events, so installation needs no registry crates.
[cargo-binstall](https://github.com/cargo-bins/cargo-binstall/tree/3802a8f) and
[cargo-quickinstall](https://github.com/cargo-bins/cargo-quickinstall) install
prebuilt binaries. This command also needs its patches, target generator and C
recipe at the same revision, so the package carries sources and compiles the
small host crate during installation.

## Rollout and verification

Switch the fixtures, guide and site together. Run the host tests offline,
build external projects for both targets, execute the resulting commands and
check fresh hits, conflicting pins, parallel links and interrupted publication.
Compare cold and warm builds and verify that runtime bundles and Node files
remain identical. Install a packed runtime outside the repository, compare its
SDK with the checkout's, replay a frozen build and check that every file of the
installed package is unchanged.
