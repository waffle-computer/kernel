# Private process authority in a guest Worker

The page owns the runtime. A program can ask the kernel to operate on its
descriptors. It must never receive the kernel's tables or the page's
runtime object.

## WebAssembly programs

A program Worker can run several Wasm instances. Each program sees its own
linear memory and the imports the loader gives it. Kernel code in the
Worker can also reach the shared kernel memory. It identifies the caller
from the running task.

When reading a request, copy the data the operation needs and check that
copy. Another thread can change guest memory during a call. Never check a
length or a pointer and then read it again from the guest to decide what to
copy. Validate output ranges before consuming an event or making a change.

A path alone cannot identify trusted code. The page vouches for prepared
bytes by digest. [Program admission](architecture.md#which-programs-the-kernel-trusts)
explains how a receipt authorizes a saved copy that contains those bytes.

An installed program can leave a pending file in a saved workspace. Its digest
identifies the build to request from a package on the next visit. A rename or
a hard link preserves that dependency. If the package updates the same inode,
all its names see the new build. A file left under another name that still
awaits the old build needs a source for that digest. A receipt alone cannot
supply the contents.

## Programs with JavaScript

A program with an [adapter](guides/program-adapters.md) gets its own
Worker. Its JavaScript can change globals and prototypes in that realm.
The Worker has no kernel tables. It passes requests through private
buffers to the Worker that makes kernel calls for it. Keep the identity of
the caller on the kernel side. Treat every byte the program supplies as
untrusted, including messages from its port.

The page selects the adapter module. Serve the
[runner's response header](guides/program-adapters.md#send-this-header-with-the-runner)
with the Worker script. Validate port messages and use the process symbols
on `ConnectedProgram` when checking parentage. A PID alone can be reused.

## GPU guest boundary

A command needs a graphics session to open a GPU connection.
The page checks the process tree and keeps the grants. The program
gets a connection number valid only for its own image. Its Worker
copies requests and replies between guest memory and the connection.
Keep the control buffers private.

The page owns surfaces. The display Worker presents pixels and replays
WebGPU commands. See [display sessions](guides/display-and-gpu.md) and
[how the service stops](architecture.md#gpu-service-reader-lifetime).

## Private network state

The kernel keeps sockets in its shared tables. The page owns the
[outbound connectors](network.md#outbound-connectors) and credentials.
A guest can request a connection. Only the connector decides whether to
open it. Use [separate origins for previews](preview.md).
