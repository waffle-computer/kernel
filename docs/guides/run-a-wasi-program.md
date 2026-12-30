# Run a WASI program

Compile a custom WASI Preview 1 command, register it on a runtime, run it with `runtime.run()`, and optionally bind a launch socket before start.

To run packaged commands from `@waffle-os/base` or another program package, see [Run an installed Wasm command](run-an-installed-command.md).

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
wat2wasm hello.wat -o public/hello.wasm
```

## Package and run with `defineProgramPackage`

Register the command with `defineProgramPackage` from `@waffle-os/runtime/programs`. Waffle writes the executable marker, instruments the Wasm source bytes for cooperative signal interruption, and launches it with the built-in `preview1` worker:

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

## Register a custom adapter or precompiled module

When you need custom launch behavior (such as binding sockets before start or launching a language runtime with `cooperative: true`), register an adapter and program directly on the runtime. Custom launchers pass an explicit worker URL built from `@waffle-os/runtime/workers/preview1` (or your own worker module) and forward `context.interruptible`:

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime();
const bytes = new Uint8Array(await (await fetch("/hello.wasm")).arrayBuffer());

runtime.registerAdapter("custom-preview1", (context, service) =>
  service.launchWorker(context, {
    worker: "/preview1-worker.js",
    request: {
      module: context.module,
      args: context.request.argv,
      env: context.request.env,
      interruptible: context.interruptible,
    },
  }),
);

await runtime.filesystem.writeFile("/bin/hello", "registered executable\n", { mode: 0o755 });
runtime.registerProgram("/bin/hello", { adapter: "custom-preview1", source: bytes });

const { stdout, exit } = await runtime.run("/bin/hello");
console.log(new TextDecoder().decode(stdout.bytes).trimEnd(), exit);
```

Passing `source` bytes runs Waffle's interrupt rewriter so `SIGINT` and `SIGKILL` stop CPU-bound loops cleanly. Passing a precompiled `WebAssembly.Module` skips rewriting and requires `cooperative: true` (plus `programs: "guest"` when calling `runtime.run()` or `runtime.spawn()`).

## Bind a socket before launch

Standard Preview 1 has no `connect` import. Programs linked with Waffle's
`waffle-sockets.o` can instead use [`runtime_net`](../host-abi.md#kernel-posix-sockets-runtime_net)
to open sockets. The following example uses the standard Preview 1 path. To give a guest a pre-connected or listening socket on fd 3 (moving the root preopen to fd 4), attach `createPreview1Network` from `@waffle-os/runtime/adapter/host` in a custom adapter built around `@waffle-os/runtime/workers/preview1`. When using a custom executor, do not bind its reserved `hostCallFd`; bootstrap rejects that collision before socket installation.

```ts
import type { NetConnect } from "@waffle-os/runtime/adapter/net";
import { createPreview1Network } from "@waffle-os/runtime/adapter/host";

// Supply the application's trusted connector on the page, never in guest env or worker data.
const connect: NetConnect = appConnect;

runtime.registerAdapter("preview1-net", async (context, service) => {
  const network = await createPreview1Network(runtime, {
    egress: { connect },
    sockets: [{ fd: 3, socket: { connect: { host: "echo.example", port: 4321 } } }],
  });
  return service.launchWorker(context, {
    worker: "/preview1-worker.js",
    network,
    request: {
      module: context.module,
      args: context.request.argv,
      env: context.request.env,
      interruptible: context.interruptible,
    },
  });
});

await runtime.filesystem.writeFile("/bin/echo-client", "registered executable\n", { mode: 0o755 });
runtime.registerProgram("/bin/echo-client", { adapter: "preview1-net", source: clientBytes });
const { stdout } = await runtime.run("/bin/echo-client");
```

The helper runs on the page, so the guest worker can block without preventing the connector from making progress. `launchWorker` owns network cleanup after handoff, including failed setup, revocation, and normal exit. Empty `sockets` creates no helper. Without `connect`, virtual loopback still works and a non-loopback socket reports `ENOTSUP` when the guest uses it. To hand a bound socket to a manual worker instead of `launchWorker`, follow the manual handoff rules in [Host ABI](../host-abi.md#preview-1-launch-sockets).

To accept connections from peers inside the same runtime over virtual loopback, replace the binding with:

```ts
const network = await createPreview1Network(runtime, {
  sockets: [{ fd: 3, socket: { listen: { host: "127.0.0.1", port: 4321 } } }],
});
```

The guest calls `sock_accept(3, flags, out_fd)` and uses the returned descriptor with `sock_recv`, `sock_send`, `sock_shutdown`, `FDFLAG_NONBLOCK`, and `poll_oneoff`. Never pass `NetConnect`, credentials, or helpers into guest worker data. See [Host ABI](../host-abi.md#preview-1-launch-sockets) and [Guest libc](../wasi-libc.md) for moved preopen discovery.
