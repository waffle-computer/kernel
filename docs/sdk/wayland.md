# Build a static Wayland client

The C SDK builds `wayland-client`, `wayland-cursor` and `libxkbcommon`
for Waffle. The client connects to a compositor supplied by the embedding
OS. Waffle provides local sockets, descriptor passing and shared files.
The [display service](../guides/display-and-gpu.md) presents frames to
canvases. It doesn't accept Wayland connections or manage desktop windows.

## Build and locate the libraries

Start in the kernel checkout with WASI SDK 35.0, a native C compiler,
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

For pthreads or writable `MAP_SHARED` buffers, set
`target=wasm32-wasip1-threads` before setting the search paths.
Restricting both paths to the target keeps host libraries out of the link.
`wayland-cursor` pulls in `wayland-client` and `libffi`
for static links. For a client without cursors, query `wayland-client`
directly. The `xkbcommon` package handles key translation and composition.
Supply keymaps and compose data in the guest.

## Compile and link

Use the selected target for the [C sysroot](../wasi-libc.md), compiler,
static libraries and linker. Compile with `-D_WASI_EMULATED_MMAN` and the
target's `pkg-config --cflags` output. For xdg-shell, also compile
`.build/wayland-sdk/xdg-shell-client-protocol.c`. Link `waffle-process.o`
and `waffle-sockets.o` from that sysroot. Place `-lwasi-emulated-mman`
after the static SDK libraries.

- For private memory, use `wasm32-wasip1` without `-matomics` or `-pthread`.
  The [SDK build](../../tools/wayland-sdk/build.ts) sets
  `-Wl,--max-memory=268435456`. These archives also match the
  [Rust target](rust.md#select-a-target) `wasm32-unknown-waffle`.
- A client that draws into a writable shared file needs shared Wasm memory,
  even if it runs on one thread. Use the `wasm32-wasip1-threads` archives
  and sysroot with
  `-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=33554432`.
  For a single-threaded command, omit the pthread entry points at link time.
- For pthreads, use the same shared memory settings, add `-pthread` and
  export `__wasi_thread_spawn` and `wasi_thread_start`.

## Check the buffer exchange

Run `bun run test:wayland-sdk`. The tests check the private archives for
atomic instructions and run a [Wayland roundtrip](../../tools/wayland-sdk/roundtrip.c)
with all four libraries on each target. They also launch Weston's unmodified
`weston-simple-shm` with and without pthreads against a
[test compositor](../../tools/wayland-sdk/compositor.ts). The client draws
through a writable [`MAP_SHARED` mapping](../guides/shared-memory-files.md)
and sends the file descriptor with [`SCM_RIGHTS` over `AF_UNIX`](../unix-sockets.md).
The peer reads the submitted buffer, compares pixels across two commits
and closes the window. The suite also checks cursor connections, keyboard
translation, composition and cleanup. See the [SDK sources](../../tools/wayland-sdk/README.md)
for the pinned protocol and library revisions.
