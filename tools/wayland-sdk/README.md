# Static Wayland clients

Run `bun tools/wayland-sdk/build.ts` with WASI SDK 34, a native C compiler, pkg-config and Expat development headers. Run `bun run test:wayland-sdk` to build and check both targets. No test runs the clients on the new kernel yet.

Select `wasm32-wasip1` or `wasm32-wasip1-threads` for the consuming build. The cursor package pulls in the client and libffi for static links.

```sh
PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_PATH="$PWD/.build/wayland-sdk/wasm32-wasip1/pkgconfig" \
  pkg-config --static --cflags --libs wayland-cursor xkbcommon
```

Add `-lwasi-emulated-mman` after the SDK libraries. Compile xdg-shell clients with the generated `xdg-shell-client-protocol.c`. See [build.ts](build.ts) for the full link recipe.

Use the same target for headers, archives, libc and the final link. The `wasm32-wasip1` libraries work with private memory and the Rust `wasm32-unknown-waffle` target. For pthreads or writable `MAP_SHARED` buffers, select `wasm32-wasip1-threads`. See [the link instructions](../../docs/sdk/wayland.md#compile-and-link).

## Design and prior art

The [WASI SDK](https://github.com/WebAssembly/wasi-sdk/blob/5a0bf653a1a06e1c18867567c5937006d3394a69/cmake/wasi-sdk-sysroot.cmake#L265-L272) selects `-pthread` by target. Waffle's C build configuration does the same. The keyboard, listener and roundtrip tests each link against the same target they compile for. This catches an accidental dependency on the threaded libc.

[Weston](https://gitlab.freedesktop.org/wayland/weston/-/blob/98bca6c281526815dc76e6b6dc1dce3c06ea14a5/clients/simple-shm.c#L259) and the cursor theme loader write through shared mappings. Compile those clients once against the shared-memory libraries. Link each with and without the thread entry points to test both launch modes. Only the pthread command imports `wasi.thread-spawn` and exports `wasi_thread_start`.

The Rust SDK already uses the repository's sysroot recipes and guest verifier. The C SDK uses those same pins and keeps the scanner, generated headers and per-target static libraries in `.build/wayland-sdk`. The host owns compilation. Waffle owns sockets, descriptor passing, memory and signals. Only the test peer understands Wayland on the host.

[Wayland](https://gitlab.freedesktop.org/wayland/wayland/-/tree/f2ecaa61a3a82944ae069de5413104ab7ba2109f) supplies the client, cursor and scanner. Building the client source list directly skips Meson's server requirements. The scanner reads the matching core XML and [stable xdg-shell](https://gitlab.freedesktop.org/wayland/wayland-protocols/-/tree/18c75ca1ac8eb1aaa5f9ef0bb0ceaf01bf4fec95). [libffi's Wasm port](https://github.com/libffi/libffi/blob/1a4d0e12b9306a7bec3652290b8d81f837c761c1/src/wasm/ffi.c) needs JavaScript table access. Wayland's connection.c needs only void callbacks with two leading words and up to twenty payload words. A checked arity selects a static Wasm indirect call.

[libxkbcommon](https://github.com/xkbcommon/libxkbcommon/blob/410800e7f09200cdc31dd7416628d71eba807c01/meson.build#L404-L447) supplies the keyboard library and its generated parser. Use its core source list with the existing archive builder. This avoids running Meson feature probes against host libraries or regenerating the parser with Bison. Keep each library's configuration private. Share public headers across targets and put each target's pkg-config files next to its archives.

The keyboard guest links all 50 core and 9 compose functions from [xkbcommon-dl](https://github.com/rust-windowing/xkbcommon-dl/blob/631fcaac6bb5607585527d8e89ddfc26fa8ec285/src/lib.rs#L188-L302). The guest owns its keymap and compose data. Waffle needs no keyboard code, dynamic loader or system keyboard database.

## Threat model and non-goals

Verify archive digests before extraction. The three Wayland archives come from GitHub's [wayland-mirror](https://github.com/wayland-mirror), because GitLab can answer a commit's address with an archive packed for a branch. Its files are the same, but its top folder and digest differ. Reject unsupported call descriptions and let Wasm enforce the target signature. The guest owns its pointers. The test peer accepts one known client and holds only a read handle while checking the submitted buffer. A general compositor, arbitrary C calls and server syscalls are outside this SDK. The private epoll declarations let the compiler parse unused server functions. Section collection must remove them.

## Verification

Check the private archives for atomic instructions and the linked client for the atomics target feature. Run a Wayland roundtrip with all four libraries and verify the guest owns its memory. Check pkg-config paths, versions and static dependencies against each target. Run key translation with and without Shift and compose a character from an in-memory table. The tests check linked symbols and imports, run every listener arity and verify the server credentials through the cursor client. [Weston's unchanged simple-shm](https://gitlab.freedesktop.org/wayland/weston/-/tree/98bca6c281526815dc76e6b6dc1dce3c06ea14a5) exercises the full path. Compare pixels across two commits, close the window and check descriptor and memory retirement. No runtime hot path or package payload changes.
