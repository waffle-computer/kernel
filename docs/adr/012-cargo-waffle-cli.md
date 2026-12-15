# 012. Build Waffle commands in the caller's Cargo project

Accepted.

## Context

The Rust fixtures used separate Cargo invocations for std, mixed C and ABI checks.
A shared link map forced serial builds. Inferring the output from a binary name and
profile missed examples and custom output directories.

## Decision

Install a Linux Cargo subcommand from a persistent kernel checkout. The
[host crate](../../tools/rust-sdk/cargo-waffle/) uses only Rust's standard library.
As `cargo-waffle` it starts Bun in the caller's directory. As `waffle-clang` it
preserves symbol names and checks one link map before Cargo can cache the result.
Neither binary ships with the runtime.

The [SDK](../sdk/rust.md) owns the compiler, target specifications, C tools,
link arguments and guest checks. Cargo owns package selection, locks, incremental
outputs and artifact paths. The SDK checks active libc requirements in the guest
and host dependency graphs before applying a command-local paths override.
An incompatible pin fails the build. The same engine builds the core-only ABI
and mixed probes and the std commands.

A digest identifies a patched compiler and both targets. A separate digest
identifies an executable linker copy by compiler stage, host binary, C inputs
and recipe. Each writer holds a local file lock, validates its temporary directory,
writes the receipt last and renames the directory before releasing the lock.
Builds share immutable inputs and need no lock during project compilation.

## Threat model and non-goals

Trust the checkout, tools, project and local cache owner. Detect conflicting
configuration, incomplete installs, interrupted writers, incorrect links and
invalid or stale commands. Build scripts and procedural macros have the caller's
permissions. The cache requires local flock and atomic rename. Hostile writers,
network filesystems, reactors and custom entry points are outside this contract.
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

## Rollout and verification

Switch the fixtures, guide and site together. Run the host tests offline,
build external projects for both targets, execute the resulting commands and
check fresh hits, conflicting pins, parallel links and interrupted publication.
Compare cold and warm builds and verify that runtime bundles and Node files
remain identical.
