# How Waffle works

A page creates one runtime. Two commands started by that page can open the same
file, exchange data through a pipe and reach the same loopback server. Closing a
command releases its descriptors. The filesystem stays open for the next command.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/waffle-overview.dark.svg">
  <img alt="The page owns a filesystem worker, a process owner, and a loopback network. Guest workers borrow the filesystem and process services, talk through shared-memory pipes and Unix sockets, and reach the network through shared rings. The filesystem uses memory or OPFS." src="assets/waffle-overview.light.svg">
</picture>

## Follow a command

1. The page installs a command under a path such as `/usr/bin/grep`. With
   `onDemand`, Waffle can publish the name before it downloads the executable.
2. At launch, the process service reserves a PID and records the arguments,
   environment, working directory and inherited descriptors. The process owner
   manages the process table. A guest worker runs the WebAssembly module.
3. The browser's WebAssembly engine executes the instructions directly. A guest
   call such as `read` enters the host adapter, which sends the request to the
   filesystem kernel over shared memory. The guest can block there while the
   page continues to handle input.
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
For code in another realm, pass a port from `runtime.createViewPort(grants)`
and connect it with `connectRuntimeView(port)`. Choose the grants for that view.

The [filesystem](vfs.md) starts in memory unless you select a persistent root.
[Loopback listeners](network.md) belong to this runtime. A second browser tab
cannot reach one by opening the same port on the device.

## Stop a command or end a session

On a forced stop, Waffle records the outcome and fences access to resources.
It waits for filesystem operations to reach a safe point before terminating
the worker. This is why an [observed exit](process-observation.md) can precede
memory release. Await `runtime.dispose()` at the end of the session, including
when a command fails.

See the [architecture](architecture.md) for module boundaries and the
[editable diagram](assets/waffle-overview.excalidraw) for the layout above.
