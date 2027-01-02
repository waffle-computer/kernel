# Run threads and start child processes

Use pthreads for workers that share a heap. Use `posix_spawn` when the
child should start another executable. If the child must run code from the
caller first, choose a fork profile at link time or start the child in a
function of its own.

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
and link with the same target. This example declares a maximum of 512
Wasm pages. [The runtime reserves more](../shared-memory.md#size-for-safari).

```sh
"$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1-threads \
  --sysroot="$THREADS_SYSROOT" -pthread join.c \
  "$THREADS_SYSROOT/lib/wasm32-wasip1-threads/waffle-process.o" \
  -Wl,--import-memory,--export-memory,--shared-memory,--max-memory=33554432 \
  -o join.wasm
```

[Run the module](run-a-wasi-program.md) and expect exit code 0.
If you prepare it at build time, use [Wafflify](../contributor/wafflify.md)
with `--profile supervised-thread` and install the receipt with the bytes.
The command imports shared `env.memory` and `wasi.thread-spawn`. Each new
thread enters `wasi_thread_start` with an image-local thread ID and the
argument supplied by libc. The pthread startup code initializes thread-local
storage (TLS). Use [`/proc/self/task`](../reference/procfs-devfs.md) to
inspect public task IDs.

With JSPI, several threads of one process can take turns in the same
WebAssembly instance in a Worker. Each thread keeps its own stack, TLS
base and interrupt counter while it waits. The Worker charges the function
tables once per instance. Programs that use continuation fork, change
tables or have mutable globals the runtime cannot save get a separate
instance for each active thread. Threads that map files can share an
instance. Each thread tracks its own pending reads, writes and waits,
even when two threads access the same part of a file.

A process runs up to 128 threads besides its main thread.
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
An unblocked thread can take a process signal. A successful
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
program's `prepared` field. After the program captures its state, the kernel creates
the child. The parent gets the PID and the child gets zero. The kernel
can lend the child the parent's instance while the parent waits.

## When the child will exec

For a pthread command, use the threads sysroot with `-pthread`, import shared
memory and link `waffle-continuation-fork.o` with `waffle-process.o`. Prepare
the final module with Wafflify. The launcher checks both entry points and
the shared-memory initializer. Only the caller resumes in the child.
Follow the [pre-exec restrictions](../host-abi.md#continuation-fork).
Use `posix_spawn` to start another executable without copying the calling image.
The child must open its own graphics connection.

The child can start threads and fork again. A lock that another thread held
during the fork stays locked in the child, so call only async-signal-safe
functions before `exec`.

## Start a child in a function

In a threaded C program, include `<wasi/waffle_fork_call.h>` and call
[`__waffle_fork_call(child, argument)`](../wasi-libc.md#start-a-child-in-a-function).
The parent gets the child's PID. The child runs `child(argument)` in a copy of
the parent's memory and exits with the function's return value. It can call
`setsid`, `dup2` or `chdir` and then `exec`. Use `fork()` when both processes
need to resume at the call site.

Languages without Waffle libc can import
[`runtime_proc.fork_call`](../host-abi.md#a-child-that-begins-in-a-function)
directly. Neither form needs a fork object or the continuation transform.
For a page's own program, use Wafflify so the kernel can stop other threads
in atomic waits while it copies memory.

## What a fork does to the other threads

In a program with threads, two things
[differ from Linux](../host-abi.md#how-a-fork-beside-threads-differs-from-linux),
for `fork` and for `fork_call`:

- All threads of the program stand still while the kernel copies the memory.
  A large heap makes that longer.
- A thread that computes without calling the kernel delays the start until its
  next call or its next checkpoint in a loop.

### Which programs pay for the copy

The kernel copies the whole memory that a program has, also the part that it
never used. So this matters for a program with all three of these:

- several threads that must not stand still, such as an event loop
- a large memory from the start, which it needs to get more than
  [256 MiB](../shared-memory.md)
- children that start with `fork` or `fork_call` instead of `posix_spawn`

One Rust program started the same small command 40 times with each method,
`posix_spawn` and `fork_call`. It began with 272 MiB. For one child at a time
the table has the median time until the command began. For eight at once it has
the longest gap between two clock reads on another thread of the program. All
times are milliseconds from single runs on a busy desktop computer.

| Browser  | Median start, spawn | Median start, copy | Longest gap, spawn | Longest gap, copy |
| -------- | ------------------: | -----------------: | -----------------: | ----------------: |
| Chromium |                 0.2 |                 48 |                  8 |               415 |
| Firefox  |                 0.4 |                 58 |                  9 |               547 |
| WebKit   |                 0.3 |                 17 |                0.4 |               303 |

The children's memories count too. In these runs with eight at once, the browser
held about 0.6 GiB more than with `posix_spawn`.

With 256 MiB more in use, the median start by copy took 36 to 138 ms. In an
earlier round the same program with its usual small memory needed 0.6 to 2.5 ms.

Use `posix_spawn` where you can. With `POSIX_SPAWN_SETSID` or
`POSIX_SPAWN_SETPGROUP` it also starts a child in a new session or process
group, which is often the only reason to fork. Otherwise start children early,
before the heap grows.
