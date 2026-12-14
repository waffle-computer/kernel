# Static Wayland clients

Run `bun tools/wayland-sdk/build.ts` with WASI SDK 34, a native C compiler, pkg-config and Expat development headers. Run `bun run test:wayland-sdk` to build and exercise both targets in Waffle.

Use `.build/wayland-sdk/include` and the archives under `.build/wayland-sdk/<target>`. Link the cursor library before the client library, then `libffi.a` and `-lwasi-emulated-mman`. Compile xdg-shell clients with the generated `xdg-shell-client-protocol.c`. See [build.ts](build.ts) for the full link recipe.

Compile each library with its target sysroot. Both final links use the atomics-enabled libc, process and socket objects from `wasm32-wasip1-threads`. The ordinary `wasm32-wasip1` objects lack atomics. Only the threaded command imports `wasi.thread-spawn` and exports `wasi_thread_start`.

## Design and prior art

The Rust SDK already uses the repository's sysroot recipes and guest verifier. The C SDK uses those same pins and keeps the scanner, generated headers and per-target static libraries in `.build/wayland-sdk`. The host owns compilation. Waffle owns sockets, descriptor passing, memory and signals. Only the test peer understands Wayland on the host.

[Wayland](https://gitlab.freedesktop.org/wayland/wayland/-/tree/f2ecaa61a3a82944ae069de5413104ab7ba2109f) supplies the client, cursor and scanner. Building the client source list directly skips Meson's server requirements. The scanner reads the matching core XML and [stable xdg-shell](https://gitlab.freedesktop.org/wayland/wayland-protocols/-/tree/18c75ca1ac8eb1aaa5f9ef0bb0ceaf01bf4fec95). [libffi's Wasm port](https://github.com/libffi/libffi/blob/1a4d0e12b9306a7bec3652290b8d81f837c761c1/src/wasm/ffi.c) needs JavaScript table access. Wayland's connection.c needs only void callbacks with two leading words and up to twenty payload words. A checked arity selects a static Wasm indirect call.

## Threat model and non-goals

Verify archive digests before extraction. Reject unsupported call descriptions and let Wasm enforce the target signature. The guest owns its pointers. The test peer accepts one known client and holds only a read handle while checking the submitted buffer. A general compositor, arbitrary C calls and server syscalls are outside this SDK. The private epoll declarations let the compiler parse unused server functions. Section collection must remove them.

## Verification

The tests check linked symbols and imports, run every listener arity and verify the server credentials through the cursor client. [Weston's unchanged simple-shm](https://gitlab.freedesktop.org/wayland/weston/-/tree/98bca6c281526815dc76e6b6dc1dce3c06ea14a5) exercises the full path. Compare pixels across two commits, close the window and check descriptor and memory retirement. No runtime hot path or package payload changes.
