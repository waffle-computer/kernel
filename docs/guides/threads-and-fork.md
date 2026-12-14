# Run threads and start child processes

Use pthreads for workers that share a heap. Use `posix_spawn` when the
child should start another executable. Choose a fork profile at link time
if the child must run code from the caller first.

## Start a pthread and join it

Save this as `join.c`. The worker shares `answer` with the main thread but
gets its own instance of the thread-local variable `count`. A successful
join makes the worker's write visible to the caller.

```c
#include <pthread.h>

static _Thread_local int count;
static int answer;

static void *work(void *arg) {
    answer = ++count;
    return NULL;
}

int main(void) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, work, NULL)) return 1;
    if (pthread_join(thread, NULL)) return 2;
    return answer != 1 || count != 0;
}
```

Build the [threads sysroot](../wasi-libc.md#build-and-link), then compile
and link with the same target. This example reserves a maximum of 512
Wasm pages for the shared memory.

```sh
"$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1-threads \
  --sysroot="$THREADS_SYSROOT" -pthread join.c \
  "$THREADS_SYSROOT/lib/wasm32-wasip1-threads/waffle-process.o" \
  -Wl,--import-memory,--export-memory,--shared-memory,--max-memory=33554432 \
  -o join.wasm
```

[Run the module](run-a-wasi-program.md) and expect exit code 0.
The command imports shared `env.memory` and `wasi.thread-spawn`. Each new
Worker enters `wasi_thread_start` with an image-local thread ID and the
argument supplied by libc. The pthread startup code initializes thread-local
storage (TLS). Use [`/proc/self/task`](../reference/procfs-devfs.md) to
inspect public task IDs.

Waffle supervises `memory.atomic.wait32` and `memory.atomic.wait64` so
stops and signal delivery can interrupt waits, including the main thread's
wait inside a join. Recheck the condition after waking. A stop and resume
can cause a spurious wake. Each pthread inherits its creator's signal mask.
The main thread delivers catchable signals. A successful
[`exec`](../host-abi.md#process-image-replacement) from any thread
replaces the entire image, keeps the PID and starts one main thread.

## Resume both sides of fork

Compile the following `fork.c` against the single-threaded sysroot. The child
exits with code 7. The parent's exit code is zero only if it reaps that child
and sees the expected status.

```c
#include <sys/wait.h>
#include <unistd.h>

int main(void) {
    pid_t child = fork();
    if (child < 0) return 1;
    if (child == 0) _exit(7);
    int status;
    if (waitpid(child, &status, 0) != child) return 2;
    return !WIFEXITED(status) || WEXITSTATUS(status) != 7;
}
```

Put the [Wafflify CLI](../contributor/wafflify.md) on `PATH`. Produce the raw
module first, then generate the executable and its receipt together.

```sh
lib="$PATCHED_SYSROOT/lib/wasm32-wasip1"
"$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1 \
  --sysroot="$PATCHED_SYSROOT" -D_WAFFLE_CONTINUATION_FORK fork.c \
  "$lib/waffle-process.o" "$lib/waffle-continuation-fork.o" \
  -Wl,--max-memory=268435456 -o fork.raw.wasm
wafflify process fork.raw.wasm -o fork.wasm --json --receipt fork.json
```

For a filesystem executable, load `receipt` from your trusted `fork.json`
and `bytes` as a `Uint8Array` containing `fork.wasm`. Configure the page's
runtime at startup.

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime({ preparedReceipts: [receipt] });
try {
  await runtime.filesystem.writeFile("/fork", bytes, { mode: 0o755 });
  const { exit } = await runtime.run("/fork");
  console.log(exit);
} finally {
  await runtime.dispose();
}
```

The loader selects the receipt by the file revision's output hash. For a
[registered program](install-program-packages.md), put the receipt in the
program's `prepared` field. The process owner reserves a child, restores
its copy of the private memory and publishes it before either side resumes.
The parent gets the PID and the child gets zero.

## When the child will exec

[Phase 1 fork](../host-abi.md#fork-phase-1) borrows the parent's execution
image for a restricted child path. It uses `fork_begin`, `fork_restore`
and `fork_exit`. Build with `_WAFFLE_FORK_PROFILE`, `-mllvm -wasm-enable-sjlj`,
`-lsetjmp` and `waffle-fork.o` alongside `waffle-process.o`. Keep these imports out
of continuation builds.

Continuation fork requires a prepared single-threaded Preview 1 command
with private memory. Threaded commands, memory groups and graphics launches
are excluded. Even a threaded command that has yet to start its first
pthread cannot fork. Use `posix_spawn` for a new executable without copying
the calling image.
