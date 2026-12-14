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

| Rust target | C sysroot | Use |
| --- | --- | --- |
| `wasm32-unknown-waffle` | `wasm32-wasip1` | Single-threaded commands, including [continuation fork](../guides/threads-and-fork.md#resume-both-sides-of-fork) |
| `wasm32-unknown-waffle-threads` | `wasm32-wasip1-threads` | Shared linear memory, atomics and `std::thread` |

These are generated target files. Installing a stock target with `rustup`
alone leaves out the Waffle libraries and linker settings.

## Build a command from the checkout

Complete the [repository setup](../development.md#set-up). Set
`WASI_SDK_PATH` to WASI SDK 34.0 and install the SDK compiler with `rust-src`.

```sh
bun tools/rust-sdk/install-nightly.ts
```

The installer selects `nightly-2026-09-15`. To build the included
[Unix example](../../tools/rust-sdk/unix/), run this TypeScript with Bun
from a file at the repository root. Use an empty temporary directory so
each build has its own copy of the compiler and library.

```ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stdCommands } from "./tools/rust-sdk/std.ts";
import { DEFAULT_WASI_TARGET } from "./tools/wasi-libc-install.ts";

const dir = await mkdtemp(join(tmpdir(), "waffle-rust-"));
try {
  const build = await stdCommands(dir, DEFAULT_WASI_TARGET);
  const bytes = await build({ project: "unix", bin: "waffle-unix", profile: "release" });
  await Bun.write("waffle-unix.wasm", bytes);
} finally {
  await rm(dir, { recursive: true, force: true });
}
```

`project` names a Cargo project relative to `tools/rust-sdk/`. For a
threaded example, use `WASI_THREADS_TARGET` with `project: "threads"`,
`bin: "waffle-threads"` and `libc: true`. Keep the project's lockfile.
The [command builder](../../tools/rust-sdk/std.ts) builds one binary at a
time and verifies its link map and Wasm imports before returning bytes.

## Use the same libraries throughout a build

[Library staging](../../tools/rust-sdk/library.ts) checks the compiler
revision, copies the Rust library sources and patches `std` and the
vendored `libc` crate at 0.2.191. Cargo uses `-Zjson-target-spec`,
`-Zbuild-std=std,panic_abort` and `--locked` with the staged compiler.
Set `libc: true` for a command that also needs the patched crate through
its own Cargo dependencies. The Rust crate supplies bindings. The
[Waffle C sysroot](../wasi-libc.md) supplies the linked implementation.

For a mixed build, follow [the C probe](../../tools/rust-sdk/mixed/build.rs)
and [link verification](../../tools/rust-sdk/build.ts). Compile C with
the matching target and `WAFFLE_C_SYSROOT`. Clang links the command with
one `_start` from `crt1-command.o`. Rust supplies `__main_argc_argv`.
The mixed probe builds `core` alone to check that boundary independently.

Run `bun run test:rust-sdk` to check the target files, mixed links, ABI,
Unix commands and threads. The [Unix tests](../../tools/rust-sdk/unix.test.ts)
show how to install the resulting bytes, pass arguments and check exit status.
