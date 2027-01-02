# Run a WASI program

Compile a custom WASI Preview 1 command, register it on a runtime, run it with `runtime.run()`.

To run packaged commands from a matching program package, see [Run an installed Wasm command](run-an-installed-command.md).

## Compile a guest

Use a `wasm32-wasip1` command with an exported `_start`, memory and
[supported imports](../host-abi.md#import-index). For larger programs,
see the [C sysroot](../wasi-libc.md), [C++20 toolchain](../cpp.md) or
[Rust SDK sources](../../tools/rust-sdk/).

If you call the compiler yourself, pass `-Xclang -disable-red-zone` to clang or `-C no-redzone=yes` to
rustc. Without it a signal handler can write over `alloca` and arrays of variable length in the function
that it interrupts. The CMake toolchain and the Rust SDK already pass it.

Save this example as `hello.wat` and compile it with [WABT](https://github.com/WebAssembly/wabt):

```wat
(module
	(import "wasi_snapshot_preview1" "fd_write"
		(func $fd_write (param i32 i32 i32 i32) (result i32)))
	(import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
	(memory (export "memory") 1)
	(data (i32.const 8) "hello from a guest\n")
	(func (export "_start")
		;; iovec at address 0: pointer 8, length 19
		(i32.store (i32.const 0) (i32.const 8))
		(i32.store (i32.const 4) (i32.const 19))
		(drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 24)))
		(call $exit (i32.const 7))))
```

```sh
mkdir -p public
wat2wasm hello.wat -o public/hello.wasm
```

## Package and run with `defineProgramPackage`

Describe the command with `defineProgramPackage` from `@waffle-os/runtime/programs`. Waffle creates the executable file. On first use it loads the bytes, inserts interrupt checks and runs the command in a Worker.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { defineProgramPackage } from "@waffle-os/runtime/programs";

const helloPkg = defineProgramPackage({
  name: "hello",
  programs: [
    {
      path: "/usr/bin/hello",
      aliases: ["/bin/hello"],
      wasm: new URL("/hello.wasm", location.href),
    },
  ],
});

const runtime = createRuntime({
  programs: { onDemand: [helloPkg] },
});

try {
  const { stdout, exit } = await runtime.run("/usr/bin/hello");
  console.log(new TextDecoder().decode(stdout.bytes).trimEnd()); // hello from a guest
  console.log(exit); // { kind: "exited", code: 7, status: 7 }
} finally {
  await runtime.dispose();
}
```

Vite makes the runtime's Workers itself. With `Bun.build` or `esbuild`, build them into a folder and name it with
`files`, as shown in [Bundlers](bundlers.md#without-vite). Use [Wafflify](../contributor/program-builds.md#prepare-a-program-for-distribution)
to instrument ahead of time. Pass the receipt as `prepared` with the final bytes.

## Install bytes directly

For a single command, provide a `Uint8Array` or a loader that returns bytes or a response.
Include `prepared` if Wafflify prepared the module. Await installation before running it.

```ts
import { installPrograms } from "@waffle-os/runtime/programs"

const hello = {
  path: "/work/hello",
  async source(signal: AbortSignal) {
    const response = await fetch("/hello.wasm", { signal })
    if (!response.ok) throw new Error(response.statusText)
    return response
  },
}
const installation = await installPrograms(runtime, [{ name: "hello", programs: [hello] }])
try {
  console.log((await runtime.run(hello.path)).exit)
} finally {
  await installation.dispose()
}
```

For a program that needs JavaScript imports, see [program adapters](program-adapters.md).
For sockets, link the [Waffle C library](../wasi-libc.md) and use the
[network](../network.md) from the program.
