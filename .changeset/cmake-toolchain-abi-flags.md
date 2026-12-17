---
"@waffle-os/runtime": patch
---

The CMake toolchain now passes the Waffle ABI flags (`-fwasm-exceptions` or `-fno-exceptions`, the Wasm setjmp/longjmp flags, and `-pthread` on `wasm32-wasip1-threads`) as mandatory compiler arguments instead of with `add_compile_options()`. A project that assigns a target's `COMPILE_OPTIONS` property outright, as OpenColorIO does, or that sets `CMAKE_C_FLAGS` or `CMAKE_CXX_FLAGS` on the command line, still compiles every source with them. Before, such targets lost Wasm exception handling, so their `catch` clauses never ran and a throw ended the program with `Uncaught WebAssembly.Exception`. C and C++ link lines now carry the flags once instead of repeating `-pthread` and the exception mode.

Configuring an existing build directory with a different `WAFFLE_TARGET` or `WAFFLE_EXCEPTIONS` now stops with an error that asks for a fresh build directory, because CMake keeps the compiler arguments it recorded first.
