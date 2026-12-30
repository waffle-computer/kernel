# How Waffle works

A page creates one runtime. Two commands started by that page can open the same
file, exchange data through a pipe and reach the same loopback server. Closing a
command releases its descriptors. The filesystem stays open for the next command.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/waffle-overview.dark.svg">
  <img alt="Program Workers call the kernel through shared tables. A disk Worker handles storage. One page owns the runtime." src="assets/waffle-overview.light.svg">
</picture>

## Follow a command

1. The page installs a command under a path such as `/usr/bin/grep`. With
   `onDemand`, Waffle can publish the name before it downloads the executable.
2. The kernel assigns a PID and sets up arguments, the working directory,
   environment and inherited descriptors. A Worker runs the Wasm module.
3. A read can return data from the shared file cache. When a program must
   wait, JSPI suspends its stack. Another program can run in the same Worker.
4. `run()` returns the exit result and captured output. Use `spawn()` when you
   need a handle to stream data or signal the process before it exits.

Waffle accepts executable Wasm files as well as registered commands. It checks
a prepared program against its receipt. For files, the page can supply trusted
`preparedReceipts` keyed by output digest, so a copy can run under a new name.
Ordinary unprepared bytes go through admission and interrupt instrumentation.
See [program loading](guides/configure-program-loading.md).

## Share resources deliberately

The guest sees its own descriptor table. A child can inherit an open file
description, including its offset. It cannot dispose the page's filesystem.
A second tab can [follow the leader's terminals](guides/runtime-views.md)
and read the application state the leader publishes.

The [filesystem](vfs.md) starts in memory unless you select a persistent root.
[Loopback listeners](network.md) belong to this runtime. A second browser tab
cannot reach one by opening the same port on the device.

## Stop a command or end a session

Call `command.kill()` to stop a command and its descendants. Await
[the result](process-observation.md) to learn how the first process ended.
Await `runtime.dispose()` when you finish with the whole session.

See the [architecture](architecture.md) for module boundaries and the
[editable diagram](assets/waffle-overview.excalidraw) for the layout above.
