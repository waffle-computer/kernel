# Build a C++20 command

The [sysroot installer](wasi-libc.md#build-and-link) downloads the Waffle libc that your runtime pins. The [version matrix](reference/compatibility.md#version-matrix) names it.

Use wasi-sdk 35.0 and a Waffle sysroot built for the same target as your program.
On Linux, set `WASI_SDK_PATH` to the SDK directory and pick a new output directory.
The [sysroot installer](wasi-libc.md#build-and-link) checks both archives and installs
the C headers, libc, libc++, libc++abi and libunwind together.

```sh
waffle="$PWD/node_modules/@waffle-os/runtime"
target=wasm32-wasip1
sysroot="$PWD/sysroot-$target"
bash "$waffle/scripts/build-wasi-libc.sh" --target "$target" --cpp "$sysroot"
```

For a command that creates threads, set `target=wasm32-wasip1-threads` before
setting `sysroot` and running the installer.

## Configure with CMake

Use CMake 3.31 or newer. Run this in a project with a `CMakeLists.txt`.

```sh
cmake -S . -B "build-$target" \
  -DCMAKE_TOOLCHAIN_FILE="$waffle/cmake/waffle-toolchain.cmake" \
  -DCMAKE_POLICY_DEFAULT_CMP0137=NEW \
  -DCMAKE_CXX_STANDARD=20 \
  -DWAFFLE_SDK_PATH="$WASI_SDK_PATH" \
  -DWAFFLE_SYSROOT="$sysroot" -DWAFFLE_TARGET="$target"
cmake --build "build-$target"
```

C and C++ executables get the `.wasm` suffix. For projects with a minimum CMake
version below 3.24, `CMP0137=NEW` passes the toolchain inputs to whole-project
`try_compile` checks. Use a fresh build directory when switching targets.

The toolchain sets the flags the Waffle ABI needs (the exception mode, Wasm
setjmp/longjmp, and `-pthread` on the threads target) as arguments of the
compiler itself. They reach every compile, link and `try_compile` check.
`CMAKE_<LANG>_FLAGS` and a target's `COMPILE_OPTIONS` add to them but cannot
replace them. CMake records these arguments when it first finds the compiler, so
configuring an existing build directory with a different `WAFFLE_TARGET` or
`WAFFLE_EXCEPTIONS` stops with an error. Use a fresh build directory instead.

To run one of the project's executables as a code generator during the build, set
`CMAKE_CROSSCOMPILING_EMULATOR` to the
[command runner](contributor/program-builds.md#run-a-command-on-the-build-host).

| Cache variable | Default | Effect |
| --- | --- | --- |
| `WAFFLE_SDK_PATH` | `$WASI_SDK_PATH` | Directory containing `bin/clang`, `clang++`, `llvm-ar` and `llvm-ranlib` |
| `WAFFLE_SYSROOT` | Required | Directory installed with `--cpp` |
| `WAFFLE_TARGET` | `wasm32-wasip1` | Set to `wasm32-wasip1-threads` for shared memory and pthreads |
| `WAFFLE_EXCEPTIONS` | `ON` | Select `eh` or, with `OFF`, `noeh` |
| `WAFFLE_PROFILE` | `ON` | Link `waffle-process.o` for process and filesystem calls |
| `WAFFLE_SOCKETS` | `OFF` | Link `waffle-sockets.o` for POSIX sockets |
| `WAFFLE_LOCKS` | `OFF` | Link `waffle-locks.o` for advisory file locks |

## Compile directly with clang++

For a single-threaded `main.cpp`, use the same variables as above.

```sh
cxx="$WASI_SDK_PATH/bin/clang++"
"$cxx" --target="$target" --sysroot="$sysroot" -std=c++20 \
  -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false \
  -Xclang -disable-red-zone -fwasm-exceptions -c main.cpp -o main.o
"$cxx" --target="$target" --sysroot="$sysroot" main.o \
  "$sysroot/lib/$target/waffle-process.o" \
  -Wl,-mllvm,-wasm-enable-sjlj -Wl,-mllvm,-wasm-use-legacy-eh=false \
  -lsetjmp --no-wasm-opt -Wl,--max-memory=268435456 \
  -fwasm-exceptions -Wl,-mllvm,-wasm-enable-eh -lunwind -o main.wasm
```

Clang selects the `eh` archives under `lib/$target`. To select `noeh`, replace
`-fwasm-exceptions` with `-fno-exceptions` in both commands and remove
`-Wl,-mllvm,-wasm-enable-eh` and `-lunwind` from the link.

Keep the SjLj and `-wasm-use-legacy-eh=false` options in both modes. They let
`setjmp` and `longjmp` use standard Wasm exception handling. Waffle rejects the
legacy encoding. For link-time optimization add `-flto` to both commands. The
linker needs the backend options too, including `-wasm-enable-eh` for C++ catches.

Keep `-Xclang -disable-red-zone` too. Without it a function that calls nothing keeps its locals below
the stack pointer, where a [signal handler](host-abi.md#host-driven-signal-dispatch-and-syscall-restart)
can write over `alloca` and arrays of variable length.

For `wasm32-wasip1-threads`, add `-pthread` to both commands and replace the
256 MiB memory option with these two linker arguments.

```sh
-Wl,--export=__wasi_thread_spawn,--export=wasi_thread_start \
-Wl,--import-memory,--export-memory,--max-memory=33554432
```

The shared maximum is 32 MiB (512 pages). A program that starts threads needs the
`wasi.thread-spawn` import and the `wasi_thread_start` entry point, see
[threaded program imports](host-abi.md#threaded-program-imports). The exports keep both even
when nothing in the command calls `pthread_create`. Without them such a command runs too.

A program with shared memory that needs more than 256 MiB, up to 3.75 GiB, raises
`--max-memory` and also sets `-Wl,--initial-memory=` above 256 MiB. Without the
larger initial size it gets 256 MiB. [Shared memory](shared-memory.md) has the
full rule.

For build-time preparation of a threaded command, use [Wafflify](contributor/wafflify.md)
with `--profile supervised-thread`.

## Runtime behavior

With the process profile, `std::filesystem::remove_all` and
`std::filesystem::directory_iterator` open directories with `O_CLOEXEC`.
A child launched by `posix_spawn` does not inherit those descriptors.
`std::filesystem::copy_file` keeps LLVM libc++'s upstream open flags, which
omit `O_CLOEXEC`.

Wasm exceptions unwind in a single phase. An uncaught exception can escape
`_start` or `wasi_thread_start` as a `WebAssembly.Exception`. Waffle reports
`Uncaught WebAssembly.Exception` and exits the process with status 1.
