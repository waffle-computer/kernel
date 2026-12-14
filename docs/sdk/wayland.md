# Build a static Wayland client

The C SDK builds `wayland-client`, `wayland-cursor` and `libxkbcommon`
for Waffle. The client connects to a compositor supplied by the embedding
OS. Waffle provides local sockets, descriptor passing and shared files.
The [display service](../guides/display-and-gpu.md) presents frames to
canvases. It doesn't accept Wayland connections or manage desktop windows.

## Build and locate the libraries

Start in the kernel checkout with WASI SDK 34.0, a native C compiler,
`pkg-config` and Expat development headers. Set `WASI_SDK_PATH` to the SDK.
The native scanner generates protocol headers and client code.

```sh
bun tools/wayland-sdk/build.ts
target=wasm32-wasip1
sdk="$PWD/.build/wayland-sdk"
export PKG_CONFIG_ALLOW_CROSS=1
export PKG_CONFIG_PATH="$sdk/$target/pkgconfig"
export PKG_CONFIG_LIBDIR="$PKG_CONFIG_PATH"
pkg-config --static --cflags --libs wayland-cursor xkbcommon
```

For a pthread client, select `wasm32-wasip1-threads` before setting the
search paths. Restricting both paths to the target keeps host libraries
out of the link. `wayland-cursor` pulls in `wayland-client` and `libffi`
for static links. For a client without cursors, query `wayland-client`
directly. The `xkbcommon` package handles key translation and composition.
Supply keymaps and compose data in the guest.

## Compile and link

Follow [the SDK build](../../tools/wayland-sdk/build.ts) for the compiler
and linker argument order.

1. Compile client objects against the selected [C sysroot](../wasi-libc.md)
   with `-D_WASI_EMULATED_MMAN -matomics -mbulk-memory` and the target's
   `pkg-config --cflags` output. For xdg-shell, also compile the generated
   `.build/wayland-sdk/xdg-shell-client-protocol.c`.
2. For **both** targets, use the `wasm32-wasip1-threads` sysroot for the
   final link. Its libc, `waffle-process.o` and `waffle-sockets.o` support
   atomics. Place `-lwasi-emulated-mman` after the static SDK libraries.
3. Import and export shared memory with a maximum. The SDK uses
   `-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=33554432`.
   Only the pthread command imports `wasi.thread-spawn` and exports
   `wasi_thread_start`.

## Check the buffer exchange

Run `bun run test:wayland-sdk`. The test launches Weston's unmodified
`weston-simple-shm` on both targets against a
[test compositor](../../tools/wayland-sdk/compositor.ts). The client draws
through a writable [`MAP_SHARED` mapping](../guides/shared-memory-files.md)
and sends the file descriptor with [`SCM_RIGHTS` over `AF_UNIX`](../unix-sockets.md).
The peer reads the submitted buffer, compares pixels across two commits
and closes the window. The suite also checks cursor connections, keyboard
translation, composition and cleanup. See the [SDK sources](../../tools/wayland-sdk/README.md)
for the pinned protocol and library revisions.
