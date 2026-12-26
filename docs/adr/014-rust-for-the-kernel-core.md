# 014. Rust for the kernel's core

## Status

Accepted on 2026-12-23. The first part is here: the skeleton and the calls that programs make most. TypeScript still
answers every call in a page. Rust takes over when it passes the same tests in the browsers and on iOS, and then the
TypeScript core is deleted.

## Context

All Workers of a page share one set of tables: processes, descriptors, pipes, signals, names, inodes and the contents of
files. The core is the code that works on them under one lock. Everything else asks the core, through
`packages/waffle/kernel/core.ts`.

Three things make that code hard:

- **It is on the path of every system call.** A program that can be suspended pays for each step into JavaScript: about
  51 ns in Firefox, 14 in Chromium and 3 in WebKit. A step into another WebAssembly module costs about 1.5 ns in all
  three.
- **A Worker can end at any instruction,** because a page may terminate it. What it had half done has to be undone by
  another Worker.
- **Workers read without the lock.** The order of plain memory accesses matters there, and JavaScript promises little
  about it.

Five calls (`open`, `close`, `dup`, `stat` and `sigprocmask`) were written in both languages and measured inside real
commands. In a loop of `clear`, TypeScript took 2.8 times as long for them as Rust in Chromium, 4.2 times in Firefox and
1.2 times in WebKit. Whole commands gain less, because these calls are a small part of them: 1 to 2% for `clear`. Copying
200 files with `cp -r` was 28% faster in Firefox, and in the other two the gain was within the noise.

The page with the Rust core also works on an iPhone with Safari 27.4 and in the simulator with iOS 27.2. On the phone both
versions are about equally fast. In one run `clear` took 0.17 ms with Rust and 0.21 ms with TypeScript, a pipeline of four
commands 1.48 and 1.42 ms, and copying 200 files 7.84 and 8.42 ms.

## Decision

The kernel's core is written in Rust, in `crates/kernel`. What stays TypeScript is what only JavaScript can do: starting
Workers, making instances and memories, suspending a program, timers, the disk and the page's interface.

- **Two modules.** `core` has the calls. Each Worker has one instance of it, on the shared memory with the tables. `bridge`
  is a small module beside each program. It sees the program's memory, copies arguments and results, and calls `core`
  directly. A program reaches nothing else of the kernel's memory.
- **No state outside the tables.** The instances of all Workers share one memory, so a module may have no data, no stack in
  memory and no variables but the few registers that are named. The compiler decides whether there are any, so
  `packages/waffle/scripts/kernel-module.ts` looks at every build and refuses one that has them.
- **No allocation and no dependencies.** The crates use neither `std` nor `alloc`. `unsafe` stays in the files that touch
  memory or offer a call.
- **Every change can be undone.** A call writes each old value to a list in the tables before it changes it. When a Worker
  ends in the middle, another one puts the old values back, or finishes a change that was complete.
- **The module never waits, and calls no JavaScript with the lock held.** A call that can't go on answers "not yet" and has
  changed nothing. JavaScript suspends the program and makes the call again.
- **One list of numbers.** Offsets, states and error numbers come from TypeScript.
  `packages/waffle/tooling/kernel-tables.ts` writes them down for Rust, and `bun run check:kernel-tables` fails when the two
  differ. Both sides also carry a checksum of the list, so a module for other tables does not start.
- **One core in the end.** The two versions exist side by side only while calls move over. A call that Rust does not have
  yet goes on in TypeScript, on the same tables and under the same lock. The suite `compare` makes each call on both and
  compares all tables. For programs with a memory of their own it also stops both at every step.

### How it is built and loaded

`bun packages/waffle/scripts/build-kernel.ts DIRECTORY` builds the modules with the pinned Rust toolchain for
`wasm32-unknown-unknown`. The crates are a workspace of their own, because the one in `crates/` is part of the source
archive of every program. They set `RUSTC_BOOTSTRAP` for two unstable features: assembly for WebAssembly, which is the only
way to return several values, and waking a sleeping thread.

Two more builds are only for tests. `crates/kernel/pauses` is a program for the developer's computer that adds a call to
JavaScript before every access to shared memory, so that a test can stop a Worker there.

A page loads one file, `kernel.wasm`, at the same time as its programs. `bridge` is in it twice, as custom sections: one for
programs with a memory of their own, one for those that share it between threads. Each file more would delay the start. The
page compiles the modules once and sends them to its Workers. Nothing in the package loads them yet: a caller gives
`SystemOptions.core` a function that gets the bytes of the file.

`bun run prepare:package` puts `kernel.wasm` and `kernel-lanes.wasm` into `packages/waffle/kernel/core/`, with their checksums and
a hash of the sources they were built from, and builds them again only when that hash differs. CI builds them once and hands
them to its other jobs and to a release, as it does with `wafflify.wasm`. The published archive leaves them out as long as
nothing loads them.

The JavaScript that calls the modules is about 10 KB for the page and 6 KB for each Worker, compressed. A page that doesn't ask for this
core gets none of it, because its first prompt would come later. So a caller brings that along too, in `SystemOptions.core` for the
page, and its Workers are built with another `kernel/core/core-from.ts`.

Programs in a Worker of their own need a second file, `kernel-lanes.wasm`. A page loads it with the first such program. It is a
third build of `bridge`. One Worker answers the calls of all these programs, and it can't use their shared buffers as a
WebAssembly memory. So this build works in 128 KiB behind the tables, where JavaScript copies what a call names. Every page
with the Rust core has these 128 KiB from its start, because its Workers already have the memory when such a program comes.

### What a consumer's install never has

- An install runs no Cargo and needs no Rust toolchain.
- Neither the crates, `pauses`, nor the builds for tests are in the package. The repository has no compiled module.
- Until the runtime uses the Rust core, the package has no module of it at all. After that it carries the finished modules
  with a checksum, as it does for [Wafflify](009-rust-for-wasm-tooling.md).

## Consequences

- Contributors who change the core need the Rust toolchain from `rust-toolchain.toml`. Everybody else doesn't.
- A second language has to agree with the first about every number in the tables. The generated list and the checksum are
  there for that.
- A CI job of its own builds the crates and runs their tests. It runs only when the core, its tests or its tools change.
- A new page pays for the modules once. In WebKit it takes about 12 ms more processor time, most of it on threads of the
  engine. No difference was seen in when the page is ready: −0.2 ms, between −5.8 and +4.6. Its first pipeline took about
  10 ms longer (between 3 and 17). That engine has fast places for only eight memories, and the tables take one of them for
  good.
- Browsers can't show Rust source in their debuggers without debug information, which the build leaves out. The builds with
  pauses say which function of the module they are in.
