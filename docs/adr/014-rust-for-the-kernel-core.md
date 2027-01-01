# 014. Rust for the kernel's core

## Status

Accepted on 2026-12-23. The runtime loads one core, written in Rust and
compiled to WebAssembly. Applications do not select an implementation.

It took the place of an earlier core in TypeScript. Both worked on the same tables while calls
moved over, and tests made each call on both.

## Context

The page and trusted kernel Workers share one set of tables for processes, descriptors, pipes, signals, names, inodes and the contents of
files. The core is the code that works on them under one lock. Everything else asks the core.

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
- **No 64-bit answer for JavaScript.** Firefox can make a call to a Wasm function twice when that answers with an i64. So the
  same tool gives each such function a second version, which answers with the upper half and keeps the lower one for the next
  line of JavaScript, and refuses a module that offers JavaScript anything else. Only other modules call the function itself.
- **No allocation and no dependencies.** The crates use neither `std` nor `alloc`. `unsafe` stays in the files that touch
  memory or offer a call.
- **Every change can be undone.** A call writes each old value to a list in the tables before it changes it. When a Worker
  ends in the middle, another one puts the old values back, or finishes a change that was complete.
- **The module never waits, and calls no JavaScript with the lock held.** A call that can't go on answers "not yet" and has
  changed nothing. JavaScript suspends the program and makes the call again.
- **One list of numbers.** Offsets, states and error numbers come from TypeScript.
  `packages/waffle/tooling/kernel-tables.ts` writes them down for Rust, and `bun run check:kernel-tables` fails when the two
  differ. Both sides also carry a checksum of the list, so a module for other tables does not start.
- **One core.** The suite `written` checks calls against recorded answers and table digests, and interrupts Workers at
  each step to exercise recovery. The suite `on-linux` makes the calls that Linux knows on Linux and compares the answers.

### How it is built and loaded

`bun packages/waffle/scripts/build-kernel.ts DIRECTORY` builds the modules with the pinned Rust toolchain for
`wasm32-unknown-unknown`. The crates are a workspace of their own, because the one in `crates/` is part of the source
archive of every program. They set `RUSTC_BOOTSTRAP` for two unstable features: assembly for WebAssembly, which is the only
way to return several values, and waking a sleeping thread.

Two more builds are only for tests. `crates/kernel/pauses` is a program for the developer's computer that adds a call to
JavaScript before every access to shared memory, so that a test can stop a Worker there.

A page loads one file, `kernel.wasm`, at the same time as its programs. A custom section holds the bridge for shared
memory and tells the loader how to make its private-memory variant.
The page compiles both and sends the modules to its Workers.

Programs with a JavaScript adapter need a second file, `kernel-lanes.wasm`. A page loads it with the first such program. It is a
separate build of `bridge`. One Worker answers the calls of all these programs, and it can't use their shared buffers as a
WebAssembly memory. So this build works in 128 KiB behind the tables, where JavaScript copies what a call names. Every page
has these 128 KiB from its start, because its Workers already have the memory when such a program comes.

### What a consumer's install never has

- An install runs no Cargo and needs no Rust toolchain.
- Neither the crates, `pauses`, nor the builds for tests are in the package. The repository has no compiled module.
- The package carries the finished Wasm modules. The build checks their
  digests as it does for [Wafflify](009-rust-for-wasm-tooling.md).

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
