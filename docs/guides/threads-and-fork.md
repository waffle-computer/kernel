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

A process runs up to 32 threads besides its main thread, and a page up to 64.
A pool can join every worker and start a full new pool at once: a thread
gives its place back before `pthread_join` returns. A spawn past the limit
fails with `EAGAIN` at once. See [thread limits](../host-abi.md#thread-limits).

WebKit before 327337@main ([bug 330591](https://bugs.webkit.org/show_bug.cgi?id=330591)) can
crash a Worker when a shared memory grows while another Worker of that memory starts or stops.
Safari releases without that fix, and Playwright's WebKit build, are affected; Chromium and
Firefox are not. libc takes each thread's stack from `malloc`, so a program whose heap grows
while it creates or joins threads can hit it. Grow the heap before the first thread starts:
link with a larger `-Wl,--initial-memory=<bytes>`, or allocate what the threads will need
(128 KiB of stack each by default, plus their own allocations) and free it. Keep such a block
observable, for example by storing the pointer through a `volatile` or writing to it: Clang
removes an allocation the program frees without reading, and the heap does not grow.
See [shared memory](../shared-memory.md#growing-while-workers-start-or-stop).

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

For a pthread command, use the threads sysroot with `-pthread`, import shared
memory and link `waffle-continuation-fork.o` with `waffle-process.o`. Prepare
the final module with Wafflify. The launcher checks both entry points and
the shared-memory initializer. Only the caller resumes in the child.
Follow the [pre-exec restrictions](../host-abi.md#continuation-fork).
Use `posix_spawn` to start another executable without copying the calling image.
Memory groups and graphics launches cannot fork.
