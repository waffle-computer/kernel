# Waffle host ABI

Wasm programs call the kernel through WASI Preview 1 and the imports below.
The [Waffle C library](wasi-libc.md) supplies the POSIX interfaces.

## Contents

- [Ownership](#ownership), [import index](#import-index) and [compatibility](#compatibility)
- [Admission](#process-admission), [prepared programs](#prepared-programs), [exec](#process-image-replacement) and [continuation fork](#continuation-fork)
- [Process identity](#process-identity-import), [groups](#process-groups-and-sessions), [jobs and signals](#jobs-and-signals) and [collection](#process-collection-and-reuse)
- [Descriptor flags](#descriptor-flags-and-duplication), [reopening](#reopen-an-existing-descriptor) and [terminals](#guest-pseudoterminals-tty)
- [Paths](#byte-pathnames), [permissions](#inode-permission-query), [libc](#libc-profile-imports), [watches](#guest-filesystem-watches) and [locks](#advisory-file-locks)
- [Memory groups](#memory-group-imports), [threads](#threaded-program-imports) and [notification waits](#mixed-notification-waits)
- [Network and preview](#network-and-preview), [POSIX sockets](#kernel-posix-sockets-runtime_net), [WebGPU](#webgpu-presentation) and [audio and media](#audio-and-media)

## Ownership

The page creates one runtime. The kernel keeps process and descriptor tables
in shared memory. A Wasm program calls the kernel in its Worker, using its own
linear memory for arguments and results. A [program with JavaScript](guides/program-adapters.md)
runs in a separate Worker and sends its calls to a Worker with access to the tables.

## Import index

`bun run check:owners` compares the `runtime_proc`, `runtime_fs`, `runtime_shm`
and `runtime_net` lists with what the kernel answers: the exports of the Rust bridge, and the
imports that TypeScript still supplies beside it. The graphics, audio and media imports below
are documented separately from those four checked sets.

- `runtime_proc`: `getpid`, `process_id`, `thread_id`, `thread_id_of`, `thread_kill`, `thread_exit`, `parent_process_id`, `spawn`, `exec`, `fork_reserve`, `fork_resume`, `fork_call`, `pipe2`, `tty_openpt`, `tty_open_peer`, `tty_ioctl`, `dup`, `fd_dup`, `fd_cloexec`, `waitid`, `children_cpu_time`, `kill`, `kill_group`, `setpgid`, `setsid`, `getpgid`, `getsid`, `probe_process`, `start_status`, `release_start_status`, `signal`, `signal_mask`, `signal_pending`, `claim_signal`, `sigsuspend`, `sigtimedwait`, `prlimit`, `itimer_get`, `itimer_set`, `clock_nanosleep`, `reboot`, `eventfd`, `timerfd_create`, `timerfd_settime`, `timerfd_gettime`, `signalfd`, `pidfd_open`, `epoll_create1`, `epoll_ctl`, `epoll_pwait`, `ppoll`, `__waffle_fatal`, `__waffle_wait32`, `__waffle_wait64`
- `runtime_fs`: `path_filestat_set_mode`, `fd_filestat_set_mode`, `path_filestat_ext`, `fd_filestat_ext`, `path_access`, `path_open_mode`, `path_create_directory_mode`, `path_mkfifo`, `path_truncate`, `nprocessors`, `uname_release`, `path_statfs`, `fd_statfs`, `sysinfo`, `umask`, `chdir`, `fchdir`, `getcwd`, `cwd_route`, `memfd_create`, `mmap_shared`, `fd_get_seals`, `fd_add_seals`, `sync`, `fd_flock`, `fd_lock`, `inotify_add_watch`, `inotify_init1`, `inotify_rm_watch`
- `runtime_shm`: none yet
- `runtime_net`: `socket`, `socketpair`, `bind`, `listen`, `connect`, `accept4`, `getsockname`, `getpeername`, `getsockopt`, `setsockopt`, `send`, `recv`, `sendto`, `recvfrom`, `sendmsg`, `recvmsg`, `shutdown`

Only the [rewriter](#prepared-waits) may add `runtime_proc.__waffle_fatal`,
`runtime_proc.__waffle_wait32` and `runtime_proc.__waffle_wait64`. Admission
rejects a source module that imports any of the three.

Use `execvp` to replace the current program. To launch a child and collect its status, use
`posix_spawnp` and `waitpid`. The C library uses `runtime_proc.exec`, `spawn` and `waitid` for these operations.
See the [Preview 1 subset](#preview-1-imports) and [WASI threads](#threaded-program-imports).

The following calls return `-ENOSYS` in `runtime_proc` or positive
`ENOSYS` in `runtime_fs` and `runtime_shm`.

- Not built yet in `runtime_proc`: `spawn_error`, `fork_begin`, `fork_restore`, `fork_exit`, `sleep_read`, `sleep_ppoll`, `sleep_reserve`, `sleep_resume`, `fill_stdio`, `fd_kind`, `fd_reopen`, `read`, `write`, `sigqueue`, `default_signal`, `timer_create`, `timer_settime`, `timer_gettime`, `timer_getoverrun`, `timer_delete`
- Not built yet in `runtime_fs`: `path_open_cooperative`, `fd_reopen_alias`, `path_permissions_get`, `sem_attach`, `sem_detach`, `sem_wait`, `sem_post`, `sem_getvalue`, `path_realpath`, `path_probe`, `watch_open`, `watch_ready`, `watch_read`, `watch_next`, `watch_close`
- Not built yet in `runtime_shm`: `group_grow`, `shm_create`, `shm_attach`, `shm_detach`, `shm_pin`, `shm_route`, `shm_route_group`, `shm_accept`, `shm_unpin`, `shm_publish`, `shm_publication_open`, `shm_withdraw`, `futex_wait32`, `futex_wait64`, `futex_wake`, `futex_watch`, `futex_unwatch`, `parallelism`

### Calling conventions

Unless a signature says otherwise, arguments and results are `i32`. Pointers
are byte offsets into the caller's memory. Records are little-endian. On
failure `runtime_proc` and `runtime_gpu` return a negative WASI errno,
except that `runtime_proc.children_cpu_time` returns a positive errno.
Preview 1, `runtime_net` and `runtime_fs` use positive errno values, except
that `runtime_fs.sync` and the three `inotify` calls return negative errors. Success is zero unless the
call returns a value. See the [Preview 1 subset](#preview-1-imports).

### Preview 1 imports

Use module `wasi_snapshot_preview1`. The [signature table](../packages/waffle/core/preview1-abi.ts)
includes names used for admission. Of those, `fd_fdstat_set_rights`,
`proc_raise`, `sock_accept`, `sock_recv`, `sock_send` and `sock_shutdown`
return `ENOSYS`. Use [kernel sockets](#kernel-posix-sockets-runtime_net)
for socket operations.

| Implemented calls | Caller contract |
| --- | --- |
| `args_sizes_get`, `environ_sizes_get` | Two u32 outputs, string count and total bytes including each NUL. |
| `args_get`, `environ_get` | A u32 pointer array and a byte buffer of those sizes. Each pointer addresses a string in the buffer. |
| `clock_res_get`, `clock_time_get` | Write u64 nanoseconds. See [clocks](#wasi-clocks). |
| `random_get`, `sched_yield`, `proc_exit` | Fill the requested bytes, yield, or exit with the given status. Only `proc_exit` has no result. |
| `fd_read`, `fd_write`, `fd_pread`, `fd_pwrite` | Pass fd, vector pointer, count, optional i64 position for the positioned calls, and a u32 byte-count output. See [positioned I/O](#positioned-reads-and-writes). |
| `fd_seek`, `fd_tell` | Write the resulting u64 position. Seek takes a signed i64 offset and origin 0 (start), 1 (current) or 2 (end). |
| `fd_close`, `fd_renumber` | Renumber requires two open numbers. It replaces the destination and closes the source. Equal numbers leave it open. |
| `fd_prestat_get`, `fd_prestat_dir_name` | For the root preopen the first writes u32 tag 0 and length 1. The second copies `/` without a NUL when there is room. See [the root preopen](#the-root-preopen). |
| `fd_fdstat_get`, `fd_fdstat_set_flags` | See [descriptor flags](#descriptor-flags-and-duplication). |
| `fd_filestat_get`, `path_filestat_get` | Write the first 64 bytes of the [extended filestat](#libc-profile-imports). |
| `fd_filestat_set_times`, `path_filestat_set_times` | See [file times](#file-times). |
| `fd_filestat_set_size`, `fd_advise` | Set the size in bytes, or give advice 0–5. Advice does not change file contents. Pipes and FIFOs give `ESPIPE` for advice. |
| `fd_allocate` | Take a signed i64 offset and length, and reserve that range. The file grows if the range ends behind it. See [reserving space](storage.md#reserving-space-in-a-file). |
| `fd_sync`, `fd_datasync` | Wait for a [save](#booted-pid-1-systems-sync2-and-reboot2). |
| `fd_readdir` | Start at cookie 0. Entries have u64 next cookie and inode, u32 name length at 16 and type byte at 20. The name follows the 24-byte header without a NUL. Retry a partial entry from the previous cookie. A disk error ends the call, also behind entries that it has read. |
| `path_open`, `path_create_directory` | Use the [open flags and defaults](#libc-profile-imports). |
| `path_link`, `path_rename`, `path_symlink`, `path_readlink`, `path_unlink_file`, `path_remove_directory` | Use [byte paths](#byte-pathnames). Readlink requires nonzero capacity (`EINVAL` otherwise), copies at most that many bytes without a NUL and writes a u32 count. |
| `poll_oneoff` | See [poll records and flags](#poll-state). |

An I/O vector is a pair of u32 words, address then length. The kernel
checks all spans before transfer. A bad span gives `EFAULT`. More than
1,024 vectors gives `EINVAL`. A zero count ignores the vector pointer.
One call transfers at most `0x7ffff000` bytes. A short transfer counts
as success. Advance by that count before retrying. Before any progress,
a handler can interrupt a blocking read or write with `EINTR` unless it
requests restart.

The 64-byte Preview 1 filestat uses eight 8-byte slots for device, inode,
file type, link count, size, access time, modification time and change
time. File type occupies the first byte of its slot. Times are in ns.

### Prepared waits

The rewriter inserts `runtime_proc.__waffle_fatal() -> i32` at interrupt
checkpoints. Zero tells the program to continue. A nonzero result tells
it to trap. The rewriter also inserts the following two imports for
supervised atomic waits.

```text
runtime_proc.__waffle_wait32(address, expected: i32, timeout_ns: i64, offset) -> i32
runtime_proc.__waffle_wait64(address, expected: i64, timeout_ns: i64, offset) -> i32
```

These replace Wasm atomic waits. Add the unsigned byte offset to the address
without wrapping. Overflow, a span outside memory or an address misaligned
for the width returns -1. The prepared code must trap on that result.
Otherwise 0 means woken, 1 means the value differed and 2 means timeout.
A negative timeout waits indefinitely. A handler wakes the wait with 0.
Check the value again after a wake.

### Device imports

- `runtime_audio`: `open`, `write`, `read`, `wait`, `status`, `control`, `close`
- `runtime_media`: `open`, `append`, `completions`, `arena_write`, `arena_read`, `close`
- `runtime_gpu`: `open`, `append`, `completions`, `payload`, `close`

Every guest address, length and count these imports and `wasi_snapshot_preview1` take is an unsigned 32-bit value. Addresses above 2 GiB reach JavaScript as negative `i32` values. Interpret them as unsigned offsets. An iovec array that does not fit in memory is `EFAULT`.

## Audio and media

The runtime has no audio or media sessions yet. `runtime.audio()` and
`runtime.media()` reject. Leave `audio` and `media` out of command options.

## WebGPU presentation

| `runtime_gpu` import | Result in guest memory |
| --- | --- |
| `open(flags, out)` | Use flags 0. Writes a 32-bit connection ID. |
| `append(id, src, length)` | Submits command bytes. |
| `completions(id, dst, length, timeout_ns: i64, written)` | Copies replies and writes the byte count as a u32. Zero polls, a negative timeout waits indefinitely. |
| `payload(id, handle, dst, length)` | Copies a payload. The handle points to two u32 words, ID then generation. |
| `close(id)` | Ends the connection. |

These calls return 0 or a negative errno. A bad buffer span gives `-EINVAL`.
Keep the command bytes unchanged until `append` returns. A second concurrent
completion reader can get `-EBUSY`.
A timeout can return success with zero bytes. A handler can run during
`completions`. The wait continues with the same deadline.


Pass the result of `display.createGraphicsSession(onOpen)` as the `graphics` option to
`runtime.spawn` or `runtime.run`. A PTY command has its own policy even when the terminal
outlives the command. The program and everything it starts can then open the graphics card.
`open(0, out)` writes a connection ID to guest memory. The first ID of a program is 1, and an ID is
never used again. All threads of a process share its connection. A process has one open connection
at a time: `open` returns `-EMFILE` until that one has ended, and opens the next one after that. A
connection ends when the program closes it, and also when the display ends it, for example after a
command that makes no sense. The page receives `onOpen({ pid, generation, signal, bind })` after
admission. `signal` aborts when that connection ends: on guest close, exit or exec, on a broken
command, on revocation and on display shutdown. Once a program has closed a connection, the other
calls return `-EPIPE` for it, also when it had replies that nobody has read.
A forked child does not have its parent's connection and opens its own. Exec ends the old
connection, and the new program gets a higher `generation` with its first `open`. Session
revocation ends all of its programs' connections, including pending opens, and wakes a thread that
waits in `completions`.

In a browser without WebGPU `open` returns `-ENOTSUP`. In one that has WebGPU but finds no adapter,
the program opens a connection and gets the refusal as the reply to its request for an adapter.

A program that imports `runtime_gpu` can start without a graphics session. All five imports
resolve in every thread image and in the images it spawns, forks or execs. `open` returns
`-ENODEV` and leaves its output alone. No connection ID is valid, so `append`, `completions`,
`payload` and `close` return `-EBADF`, or `-EINVAL` for a span outside memory, as they do for an
unopened connection of a session. The display worker does not start. After a session is revoked,
`open` returns `-EPIPE` in every program that has it, also in one that starts later.

The bytes of a mapping, a query or shader messages don't travel in the reply. It has a `payload`
handle and a `length`, and `payload(id, handle, dst, len)` copies the bytes out once. An empty
result has the null handle and length 0, and there is nothing to copy. Each connection has room for
1,046,464 bytes and 64 results that the program hasn't copied yet, and for 64 requests without a
reply. A result is kept in one piece, so it also needs one free gap of its length beside those that
still wait. Without such a gap, or over one of these limits, the connection ends, and its calls then
return `-ENOMEM`. One mapping over 1,046,464 bytes already does that, so cut a larger read into
ranges: map one, copy its bytes, unmap the buffer, then map the next. The program must also copy
results of maps it has canceled, if their reply has a handle. Error texts in a reply are cut after
16 KiB.

The page calls `await bind(surface, resizeGeneration)` with a positive generation and gives
the client the returned binding ID for `surface_source_waffle`. The binding belongs to that
connection. Dispose it before rebinding a resized window. The runtime admits 16 active GPU bindings.

`surface.configure` takes the present mode `fifo` or `mailbox`. An undefined mode means
`fifo`, and any other is refused.

With `fifo` a binding holds one frame. While that frame is pending,
`surface.get_current_texture` completes with status `timeout` (3). Release the unusable
result handle and retry that surface on `frame-credit`. Other commands keep running.

With `mailbox` a new frame replaces one that waits, so the last frame a program presents is the
one that stays. The binding holds at most two images: the oldest, and the newest, which a third
frame replaces. The oldest gives way once the newer frame is valid and committed. Both count towards
the limits on surface images and display pixels. The image on screen is counted when the surface is
configured. If the page later puts a larger one there, that isn't counted again.

Every frame owes the guest one `frame-credit` from its present on. With `fifo` it comes when the
frame is published, abandoned or fails. With `mailbox` it comes when that has happened or the frame
was replaced, and its commit and its GPU validation are in as well. While 64 `mailbox` frames owe
their credit, `surface.get_current_texture` answers `timeout` as with `fifo`. Each credit then makes
room for exactly one frame, and a ticket can be committed however late.

Configuring the same surface handle again returns all its credits at once, and so does unmapping the
window. Late commits of those frames are refused. There are no credits for the frames a surface
still holds when

- its binding is disposed, its device is lost, or another surface handle configures the same binding,
  on this or another connection: `surface-lost` comes in their place;
- the guest itself unconfigures or releases the surface, or closes the connection: nothing comes.

A `mailbox` frame keeps its credit until validation settles. Its commit waits for validation
only while the binding holds the image. A replaced frame's commit succeeds immediately.
If validation stalls on a held frame and the compositor waits for its commit, the guest can reach
`timeout` at 64 frames. Reconfiguring the surface returns all credits and rejects pending commits.

The `present` completion carries a little-endian u32 status at byte 16 and a u32 ticket
at byte 20. An invalid present returns error (2). Ticket zero denotes failure or direct
presentation. A positive ticket identifies one staged image and never repeats on that binding.

The page calls `binding.commit(ticket)` once per ticket it wants to publish. The promise resolves
after publication. With `mailbox` it also resolves on replacement or once the frame is valid and
a newer frame has been staged, even on a hidden page or if the newer frame is gone.
The compositor can then release the buffer, answer frame callbacks and commit the next frame.
If a held frame fails, is abandoned or is cancelled, the binding rejects its commit,
even if the compositor sends it later. An early success stands even if publication fails
or the window is unmapped.

The worker keeps the previous visible size and image until a page frame tick finds both
the ready image and its matching commit. Direct frames already have page authorization and can
appear before validation finishes. A late validation error triggers `present-failed` if the frame
is still pending or was shown. A direct frame replaced before display reports no such error.

Use `binding.abandon(ticket)` to discard a frame without
publishing. Reconfiguration, loss and teardown also cancel pending frames. Disposing one
binding leaves sibling windows and compute work running.

When a connection ends, its pictures leave the screen and their memory is freed: on guest close, exit,
exec, a kill or revocation. A surface that shows something newer keeps it. Disposing a binding alone
leaves the picture until the next one, so that a resized window doesn't flicker.

## Host filesystem writes

See [whole files from the page](vfs.md#whole-files-from-the-page) for
`writeFile`, including when another reader can see part of a write.
For an atomic replacement, use [a rooted folder](vfs.md#replacing-a-file). Open the folder with
[`asUser: true`](vfs.md#rooted-filesystems) to give new files to the program user and apply that user's permissions.

## Process admission

A command needs an executable file, a compatible Wasm module and the imports
its program uses. The runtime checks imports and adds interrupt checks to
unprepared bytes. It recognizes prepared bytes by their digest.

### Prepared programs

A program can be prepared at build time: `wafflify process --receipt` instruments it, runs the
fork transform when it imports `wafflify.suspend`, and writes a receipt beside it. For an installed
command, pass the receipt as `prepared` alongside `source` or `wasm` on a `PackageProgram`. For executable files, give the page's runtime the build receipts at startup.

```ts
const runtime = createRuntime({ preparedReceipts: [receipt] })
await runtime.filesystem.writeFile("/hello", bytes, { mode: 0o755 })
const result = await runtime.run("/hello")
```

The runtime snapshots the array and validates each receipt before starting workers. It rejects
malformed or outdated receipts and conflicting entries for one output SHA-256. Entries that are
identical or differ only in `copies` are fine. The runtime checks execute permission and mount policy on each launch.
On first use of a file revision it hashes the leased bytes and selects the receipt by
`output.sha256`. Links and byte-identical copies work without path registration. Unknown
bytes go through ordinary admission. A matching receipt that fails validation stops the
launch with `ENOEXEC`. Once a registered command with a receipt has loaded, files with the same bytes
are trusted too.

The receipt records:

- `revision`: the tool revision that prepared the bytes;
- `source` and `output`: size and SHA-256 of the bytes before and after processing;
- `profile`: `ordinary` or `supervised-thread`;
- `fork`: `continuation` when the fork transform ran, otherwise `null`;
- `functions`: `[output, source, count]` runs saying which source function each output function
  came from. Rewind copies, the resume bodies split from large copies and the functions
  outlined from large bodies map to the function they come from; imports and generated
  functions have no entry;
- `copies`, only in the generated module: the absolute addresses of the files with the program's
  [copies for fork](contributor/program-builds.md#make-the-copies-for-fork-in-the-build).

The page checks the receipt against the bytes it loads. A package that cannot
supply the promised bytes fails that start with `EIO`. Its `onLoad` callback
gets the cause. A file containing prepared bytes that the runtime cannot
authenticate fails to run with `ENOEXEC`.

Only use receipts from a build you trust. A digest identifies the bytes.
It cannot prove that the build put a checkpoint in every loop.
[Program loading](architecture.md#which-programs-the-kernel-trusts) explains
when a later page can run a saved copy.

#### Store notes for shared mappings

A recipe can pass `{ storeNotes: address }` to `loadWafflifyPreparation` or use
`wafflify process --profile supervised-thread --store-notes ADDRESS`. This requires
a shared imported `env.memory` and a host that implements the mapped atomic import.
Without the option the output has no notes, and its atomic instructions in a
mapping change only the process's own copy.

Reserve a zeroed, 16-byte-aligned region of 2,129,936 bytes at a positive byte
address in initial memory. Keep it outside the stack, static data and heap. For
example, a link with a 1 MiB stack and `--global-base=4194304` can use 1048576.
The compiler checks alignment and fit. The recipe owns the linker layout.

The first two u32 words hold the lowest and highest mapped byte addresses,
inclusive. A zero high word means no mappings. The immutable i32 export
`store_notes` points 16 bytes into the reservation, to one u32 per 16 KiB
of the wasm32 address space. Then come 33 work areas of 32 KiB each. The
other two u32 words of the header belong to the host.

The host sets the mutable i32 export `note_turn` to the thread's current turn at
every thread entry and also whenever a call into the host returns, because the
turn can move during the call. A store records that turn before writing. A
crossing store marks its first piece and the exchange checks the next 16 bytes.
Bulk operations mark every destination piece, including after an interrupt
splits a long copy or fill.

A thread uses a work area from its first exchange until it ends, or already from
its start when the program has something mapped then. The reservation doesn't
grow with the number of threads that a program may have, because every program
would pay for that. A thread that finds all 33 areas taken gets one in a page
that the host adds to the memory. Each page has two. It stays with the program,
and later threads use it again, so the program stops growing once it has enough.

If the memory can't grow, the whole program is killed at the next call of a thread
without a work area, also when that call is `mmap`, or already when the thread
starts. Only while the program has nothing mapped does `mmap` answer `ENOMEM`
instead, and the program goes on.

The extra import is `runtime_proc.__waffle_atomic(i32, i32, i64, i64) -> i64`.
The arguments are the WebAssembly threads subopcode, effective byte address
and up to two operands. The compiler extends i32 operands with zeros and supplies
zeros for absent arguments. A fence uses subopcode 3 with all other arguments
zero and still runs the local fence. Stores and fences return zero. The host
checks the mapping and permissions independently of the guest's bounds and notes.

### Continuation fork

The kernel supports `fork()` for interruptible commands with a checked
`fork: "continuation"` receipt. A command can use private memory or a supervised pthread
module with one shared memory and a validated, guarded initializer. The build transforms
`wafflify.suspend` into the code that saves and restores the call stack.

1. Call `runtime_proc.fork_reserve()` before capture. It checks capacity,
   rewind code and memory. Zero means the caller may capture. On a negative
   errno, return the error without unwinding.
2. After capture the kernel creates the child. It can lend the child the
   parent's instance while the parent waits, or copy the image. The child
   does not inherit an open graphics connection.
3. `runtime_proc.fork_resume()` returns the child PID in the parent and
   zero in the child. Failure after capture resumes the parent with a
   negative errno. Handle `-EAGAIN` for capacity and `-ENOMEM` for memory
   failure on either path.

The first `fork` in a page of a program that came without its rewind code, or whose files of it do
not load, downloads `wafflify.wasm`. The page also needs the program's own bytes then. It reads them from the
installed file, and loads the program again when that file was changed or deleted, unless its package is being
uninstalled or its loads were cancelled. If the page can't get what it needs, or that takes
longer than 45 seconds, `fork_reserve` returns `-EIO`
(`-29`), as [a spawn does](#process-admission) when a file it needs cannot be fetched, and the page
gets [the reason](runtime-startup.md#files-that-fail-to-load-later). Linux has no direct equivalent,
because its `fork` loads nothing. It keeps `EAGAIN` for a limit and `ENOMEM` for memory, and
other failures keep their own errno, such as `EPERM` from a security module. `EAGAIN` would also
make a shell such as Bash wait and fork again for a file that may not exist.
`fork_reserve` also returns `-EIO` when the browser refuses the rewind code that `wafflify.wasm`
built for the program. That is a bug in Wafflify, and every `fork` of the program fails the same way.

The page also loads its own fork code with the first `fork`. If that file does not load, `fork_reserve`
returns `-EIO` to every program that waited for it, and the next `fork` loads it again.

A pthread can also fork. The child has separate memory. Only the caller resumes in the child, as its main thread, with its own signal mask. No signal is
pending there, except those that the process group got while the call was under way, as on Linux. Until successful `exec`, use only async-signal-safe operations and end with
`exec` or `_exit`. The kernel lets the child start threads and fork again, also
after failed `exec`. But a lock that another thread held during the fork stays locked in the child. If the restored pthread routine returns or the caller invokes
`pthread_exit`, libc calls `_Exit(0)` immediately. It skips copied cleanup handlers,
thread destructors, stream flushing and join notifications. This also applies inside a
cleanup handler or destructor that forked. Explicit `_exit` preserves the requested status.
The parent keeps its threads and their ordinary cleanup and join behavior.

A signal handler can fork too. The parent finishes the handler and goes on with whatever the signal
interrupted. The child goes on in the handler, and can call `exec`, `_exit` and all else that a handler can.
If it returns or jumps out of its handler, the kernel ends it with `SIGKILL` and the page's console says
why. On Linux it would go on with the interrupted code, but that part of the stack is only in the parent: no
engine lets the kernel copy the stack of a running program. After `vfork` in a handler the child has a copy
of the memory, so nothing that it writes reaches the parent, and the parent doesn't wait. In a program linked
with `-pthread`, libc refuses a `fork` in a handler with `ENOSYS`.

A command needs the continuation transform to resume a fork. Importing the
functions alone does not prepare it. See [threads and fork](guides/threads-and-fork.md).

In a program with threads, `fork` differs from Linux in [two ways](#how-a-fork-beside-threads-differs-from-linux).

### A child that begins in a function

```text
runtime_proc.fork_call(record: i32) -> i32

record (16 bytes, little-endian)
offset  0: i32 stack         stack pointer
offset  4: i32 tls_base      base of the thread-local data
offset  8: i32 start_func    function that the child calls
offset 12: i32 start_arg     its argument
```

`fork_call` starts a child in a copy of the caller's memory. The child doesn't go on where the caller was. It begins
as `wasi_thread_start(1, record)`, the export in which threads begin too. So nobody has to save a call stack,
and the program needs no continuation transform and no receipt. A program that Wafflify never saw can use the call.
The kernel passes `record` on without reading it. The layout above is what libc's `wasi_thread_start` reads.

The parent gets the child's PID as soon as the memory is copied. It never waits for the child. The child is a new
process with one thread. It has the parent's descriptors, directory, signal mask and thread-local data, and
can call `exec`, fork in both ways and start threads. When `wasi_thread_start` returns, the child exits with
status 0.

Files that the program has mapped as shared stay shared with the child. All that the caller stored in them before the
call is in the file before the child begins.

Signals need the same care as in `fork`. Enter the critical section with `signal(0, 6)` before the call. The child
inherits it, so each side leaves it with `signal(0, 8)`.

The call returns a negative errno when there is no child. Nothing is left of the attempt.

| Result | Reason |
| --- | --- |
| `-EAGAIN` | There is no room for another process or for its mappings of files. Or another thread is just mapping or unmapping a file. Or a signal waits that ends the caller as soon as it leaves the critical section. |
| `-ENOMEM` | There is no room for another memory. At the page's limit for shared memories, 4 GiB together, this answer comes at once, even when another program is about to end. The kernel waits a moment for a memory that may still come free: one that is reserved for another program or was given back just now, room below the 8 GiB of all programs together, or memory that the browser refused. Once the kernel has reserved space for a shared copy, it doesn't wait again: it returns this at once if the browser can't give the child its memory or its Wasm instance. |
| `-ENOSYS` | The caller is in a signal handler, or the program doesn't export `wasi_thread_start`. A program in a memory group would get it too, but this release [has none](#memory-group-imports). |

A program with [merged libraries](guides/link-libraries.md) can't fork in either way. The linker refuses both
imports. In a program that the kernel [doesn't trust](architecture.md#which-programs-the-kernel-trusts), the child can
use `fork_call` again but can't start threads.

### How a fork beside threads differs from Linux

Both `fork` and `fork_call` copy the memory at once. Linux copies a page only when somebody writes to it. A
program can see two differences:

- **All threads of the program stand still during the copy.** On Linux the other threads go on.
  When the program starts the next child at once, a thread that hasn't woken yet stands still for that copy too.
- **A thread that computes without calling the kernel delays the start.** The copy begins when that thread
  makes its next call or reaches its next checkpoint in a loop. Linux doesn't wait for it.
  One of the page's own programs that nobody has [prepared](#stop-polling) has no checkpoints. If a thread there
  computes or sleeps in `memory.atomic.wait32`, the start waits until its next call, however long that takes.

## Booted PID 1 systems, `sync(2)` and `reboot(2)`

Call `runtime.boot(executable, options)` before opening a terminal or running
commands on that runtime. It starts PID 1 and returns a system with `console`,
`openTerminal()`, `result` and `forceStop()`. Use the system's terminals from then on.
A missing executable gives a failed init exit in `result`. Check it even when
`boot()` resolved. Drain terminal output while the system runs.

PID 1 adopts orphaned children. A signal with a terminating default action
cannot force it to exit. From the page, use `forceStop()` to end the system.
The system also ends when init exits or requests a power action.
`runtime_proc.reboot(command)` takes `0x01234567` (restart), `0xcdef0123`
(halt) or `0x4321fedc` (power off). Success ends the system and never
returns. An unknown command gives `-EINVAL`, a runtime without a booted
system `-ENOSYS` and a system already ending `-EBUSY`.

`runtime_fs.sync()` waits for changes made before the call to reach the
disk. A handler does not interrupt that wait. It returns 0 or a negative
WASI errno. Preview 1 `fd_sync(fd)` and `fd_datasync(fd)` wait the same
way but return positive errors. See [full storage](storage.md#when-storage-is-full).

## WASI clocks

The WASI adapter supports REALTIME (0) and MONOTONIC (1). An image that runs in a process
can also read its process's CPU time (2) and the calling thread's (3), described below.
Both clock getters return `EINVAL` (28) for unknown clock IDs, and for 2 and 3 where there is
no process, without changing the output. Invalid output spans return `EFAULT` (21). Every
clock reports a resolution of one millisecond. Poll clock subscriptions accept only 0 and 1;
other clocks produce events with `EINVAL`.

Workers synchronize their monotonic clocks with the page on startup, to within some
microseconds. The kernel hides what is left of the difference, as Linux does between
processors: no thread or process reads a MONOTONIC time from before one that another has
read already. Two readings can be equal. A wait for a length of time counts from the last
time that anybody has read. If another Worker is ahead, the wait can end late by that
much. REALTIME, and a wait until a moment of it, take no part in this. Programs with a
JavaScript adapter are the exception. Their Worker has no access to the kernel's memory,
so they read its own clock, and only their own readings are in order. If another Worker
gets ahead after they set a timer, they can find it due that much too early.
Use MONOTONIC for elapsed time and REALTIME for calendar time. The latter
tracks adjustments to the computer's clock. Neither guarantees that a
suspended tab will run at a deadline.

### CPU time

The kernel counts time spent running between waits. It adds thread times
to the process total. A child starts at zero. The browser cannot report
how long the operating system left a Worker unscheduled, so these figures
can run high. There is no separate system time.

`runtime_proc.children_cpu_time(out: i32) -> i32` writes a little-endian
`u64` in nanoseconds, in steps of 10,000 ns. It returns 0 or a positive
WASI errno, including `EFAULT` for an invalid output address.

As with [Linux RUSAGE_CHILDREN](https://man7.org/linux/man-pages/man2/getrusage.2.html),
the total includes children the process reaped and descendants those
children reaped. A child that is still running or just exited contributes
nothing until a consuming wait. Children reaped automatically add nothing. A `WNOWAIT` peek leaves the total unchanged.
All threads see the same total. Request `WUSAGE` with [waitid](#typed-wait-results)
to get one child's time.

## File times

`fd_filestat_set_times` and `path_filestat_set_times` take u64 access and
modification times in nanoseconds. The flag bits are `ATIM` (1), `ATIM_NOW`
(2), `MTIM` (4) and `MTIM_NOW` (8). Each time is set
independently: `ATIM` or `MTIM` takes the given value, `ATIM_NOW` or `MTIM_NOW` takes the
filesystem clock, and neither leaves that time unchanged. A time with its `NOW` flag, or an
unknown flag bit, is `EINVAL` (28). With no time selected the call changes nothing. Any change
also sets ctime to the current time. The inode owner or root can set times on a file
without write permission. A read-only mount still blocks the change.

Filestat records report atime, mtime and ctime separately, with the full unsigned 64-bit
nanosecond value a guest set, including across reloads of OPFS workspaces. The
filesystem clock takes whole milliseconds from the computer's clock, three milliseconds
behind so that browser rounding leaves new files no later than a program's REALTIME
reading. The store orders changes in the same tick a nanosecond apart. A clock adjustment
can still put a file in the future. Mounted host folders use the host filesystem's timestamps.

Writes and truncation set mtime and ctime. Mode
changes and adding or removing a name set ctime. Reads do not update atime, as on Linux mounted
with `noatime`. Host-facing workspace metadata reports mtime in whole milliseconds.

## Process identity import

### Initial process cwd

The page passes an absolute `cwd` to `run`, `spawn` or `boot`. It defaults to `/`.
A guest can change its working directory with `chdir` or `fchdir`.

### PID

`runtime_proc.getpid()` and `process_id()` return the process ID.
`parent_process_id()` returns the parent's PID, 0 for booted PID 1 and
1 for a process with no parent row outside a booted system. A process keeps its PID through
`exec`. A fork gives the child a new PID.

`thread_id()` gives the caller's public task ID, visible under
[`/proc`](reference/procfs-devfs.md). The main thread has the process ID.
`thread_id_of(local)` translates a local thread number from `wasi.thread-spawn`
to a public ID. Local number 1 denotes the main thread.
`thread_kill(local, sig)` targets one thread in this process. Signal zero
checks whether the target exists. A thread may exit before the next call.
Both local-ID calls return `-EINVAL` for a number below 1 and `-ESRCH`
for a missing thread. `thread_kill` accepts 0–31 or 34 (libc cancellation).
It returns 0 on success and `-EINVAL` for other signals. `thread_exit()`
retires the calling secondary before libc completes its teardown. It
returns 0, or `-ESRCH` for the leader or a thread already forced to exit.

## Process groups and sessions

The threads of a process share a process group ID and session ID.

```text
runtime_proc.setpgid(pid: i32, pgid: i32) -> i32
runtime_proc.setsid() -> i32
runtime_proc.getpgid(pid: i32) -> i32
runtime_proc.getsid(pid: i32) -> i32
runtime_proc.kill_group(pgid: i32, signal: i32) -> i32
```

Use `setpgid` to create a group or join one in the same session.
PID zero selects the caller and group zero selects the target's PID.
As on [Linux](https://man7.org/linux/man-pages/man2/setpgid.2.html), a parent
cannot move a child after it has executed a new program (`EACCES`).
A session leader cannot change groups (`EPERM`). A process group leader
cannot start a new session with `setsid`.
`getpgid` and `getsid`
take 0 for the caller and return an ID or `-ESRCH`. `setsid` returns
the new session ID or `-EPERM`. `setpgid` returns 0 on success, `-EINVAL` for a negative
group, `-ESRCH` for an unrelated process, or the errors above. A target
group other than the target PID must exist in the session.

### Poll state

`poll_oneoff(in, out, count, nevents)` and [`ppoll`](#masked-poll) take
1 to 1,024 subscriptions. Use separate buffers or start the output at
the beginning of the input. Starting it inside the input after the first
byte or passing a count outside that range gives `EINVAL` for `poll_oneoff`
and `-EINVAL` for `ppoll`. A handler can end the wait even with
`SA_RESTART`, giving `EINTR` or `-EINTR` respectively.

| Record | Byte offsets |
| --- | --- |
| Subscription, 48 bytes | u64 user data at 0, u8 type at 8. For type 1 (read) or 2 (write), u32 fd at 16. |
| Clock subscription, type 0 | u32 clock at 16 (0 realtime, 1 monotonic), u64 timeout in ns at 24, precision at 32 (ignored), u16 flags at 40 (bit 0 means absolute). |
| Event, 32 bytes | Copied u64 user data at 0, u16 errno at 8, u8 type at 10, u64 byte count at 16 (zero), u16 readiness flags at 24. |

`nevents` points to a u32 count. An unknown type or clock reports
`EINVAL` in the event. Test readiness flags, not the byte count.

`poll_oneoff` marks every fd event it writes with a poll state, in `eventrwflags` bits that
Preview 1 leaves unused. Bit 0 keeps its Preview 1 meaning, `HANGUP`.

| Bit      | Name      | Meaning                           |
| -------- | --------- | --------------------------------- |
| `0x8000` | `REVENTS` | The event carries the state below |
| `0x0100` | `IN`      | `POLLIN`                          |
| `0x0400` | `OUT`     | `POLLOUT`                         |
| `0x0800` | `ERR`     | `POLLERR`                         |
| `0x1000` | `HUP`     | `POLLHUP`                         |
| `0x2000` | `NVAL`    | `POLLNVAL`                        |
| `0x4000` | `RDHUP`   | `POLLRDHUP`                       |

The low state bits `IN` through `NVAL` are Linux's `poll` values shifted left by 8 (with `0x0200`,
Linux's `POLLPRI`, staying clear), and `0x4000` carries `POLLRDHUP` in free bit 14 without shifting.
A subscription fires when its state holds its own direction's bit, `ERR`, `HUP` or `NVAL`.
libc's `poll` joins the events of one `pollfd` and masks them to the requested events as Linux
does. A closed descriptor reports `NVAL`.

- A pipe reports `IN` for queued bytes and `HUP` when its last writer closes.
  Its write end reports `OUT` when there is room for 4,096 bytes and `ERR`
  when no reader remains.

- A pseudoterminal end reports its whole state as `n_tty_poll` computes it. The master is `IN`
  while output is readable, `OUT` while its input has room, with or without a slave, and
  `HUP` once the last slave closed. A slave whose master closed is `IN | OUT | ERR | HUP`, as
  `hung_up_tty_poll` reports it.
- A stream reports only the requested direction plus applicable error
  and hangup flags. A read subscription does not report `OUT` on a writable
  socket. The following describes the combined state across subscriptions. It is `IN` while bytes wait or once its receives are shut, by the peer's
  FIN, a reset or `SHUT_RD`; `OUT` while it can send; `HUP` once both directions are shut; and
  `ERR` while an error waits for `SO_ERROR` or a read. A TCP socket is also `OUT` once its sends
  are shut, by `SHUT_WR` or a reset, where a Unix stream socket stays `OUT` only while its send
  buffer has room. A Unix stream peer's close shuts both directions, and resets the survivor with
  `ECONNRESET` when the closing end left bytes unread. A loopback TCP close resets the peer in
  place of its FIN, as `tcp_close` does, when the closing end left bytes unread or set `SO_LINGER`
  to zero seconds, and a listener's close, TCP or Unix, resets the connections it never accepted.
  The reset leaves `ECONNRESET` pending: a read reports it once, after any queued bytes, then end
  of file, and a TCP write reports it once, then fails with `EPIPE`. Once the peer's FIN had
  arrived, reads end at end of file, and `EPIPE` waits in `SO_ERROR` and for the next TCP write. A
  Unix stream write fails with `EPIPE` and leaves the error for the read. A TCP connection already
  shut both ways ignores a reset, as `tcp_reset` does. A TCP peer's clean close leaves the survivor
  open, as a FIN does. Its next write succeeds and draws the reset. A TCP send on a socket that
  never connected, including a bound or listening socket, reports any pending error first and then
  fails with `EPIPE`, as in `sk_stream_wait_connect`. A Unix stream send fails with `ENOTCONN`.
  A fresh socket that is neither connecting nor listening reports `OUT | HUP`.
  A nonblocking connect to a closed loopback port, including port zero, returns `EINPROGRESS`.
  Once refused, a nonblocking TCP socket reports `IN | OUT | ERR | HUP`. The first send, read or
  `SO_ERROR` query takes `ECONNREFUSED` and clears `ERR`. Reads then return EOF and sends fail with
  `EPIPE`. The next connect reports the refusal, or `ECONNABORTED` if the error was already taken,
  and leaves the socket unconnected. Until that connect, `listen` fails with `EINVAL` even after a
  read of `SO_ERROR`. It neither binds the socket nor consumes the refusal. An intervening shutdown
  returns `ENOTCONN`, preserves the pending error and makes later connects and listens fail with
  `EINVAL`, as in `inet_shutdown`.
  A blocking connect returns the refusal directly and leaves the socket unconnected.
  A full loopback TCP backlog leaves the connection pending. A nonblocking
  connect or the first send timeout returns `EINPROGRESS`. A later nonblocking connect or a
  later call that reaches its send timeout returns `EALREADY`, even if a signal interrupted
  the original call. The socket becomes writable when the listener has room. All connects
  already waiting on that socket succeed if it stays connected. A reset after admission but
  before `connect` returns gives `ECONNRESET`, or `ECONNABORTED` if `SO_ERROR` already took
  the reset. Closing the listener refuses a pending connection with `ECONNREFUSED`.
  Shutting down either direction of the pending client cancels its connection and
  reports `OUT | ERR | HUP` until a waiting call or `SO_ERROR` takes `ECONNRESET`.
  The first waiting call to resume after a failure gets the error, or `ECONNABORTED`
  if it was already taken. The other waiting calls get `EPIPE`. A new attempt also
  ends any outstanding calls on the canceled connection with `EPIPE`, preserving
  the new attempt's error for its own callers.
  A full Unix socket backlog still gives a nonblocking caller `EAGAIN`.
  A connecting socket reports no readiness.
- A listener accepting connections reports `IN` when a connection waits.
  After `SHUT_RD`, a Unix listener reports `IN` even with an empty queue,
  and `RDHUP` when requested. `SHUT_RDWR` adds `HUP`. A TCP listener
  stops listening on `SHUT_RD` and discards queued connections.
- A datagram socket reports `IN` for queued data on a read subscription,
  `OUT` for write interest and `ERR` for a pending error. Shutdown alone
  adds neither `IN` nor `HUP`.
- Any other stream reports the subscribed direction only: `IN` when readable for a read
  subscription, `OUT` when writable for a write subscription, and `HUP` on a hangup, which ends
  `OUT`. A stream whose readiness failed reports its error alone: `NVAL` for `EBADF`, `HUP` for
  `EPIPE` and `ERR` for any other error.

`poll_oneoff` also takes two subscription tags Preview 1 leaves unused:

- `3`, `FD_STATE` (`EVENTTYPE_FD_STATE`), laid out as `FD_READ`'s `subscription_fd_readwrite`. It
  watches a descriptor with no direction, as Linux's `poll` watches a `pollfd` whose events are 0.
  It fires only when the descriptor's state holds `ERR`, `HUP` or `NVAL`, so a socket with unread
  bytes, muted by a program that is not reading it, never wakes the wait. Its event has type `3`,
  `nbytes` 0 and the marked state, computed as for `FD_READ`.
- `4`, `FD_RDHUP` (`EVENTTYPE_FD_RDHUP`), laid out as `FD_READ`'s `subscription_fd_readwrite`. It
  watches a stream socket for receive-side close (`POLLRDHUP`) plus `ERR`, `HUP` or `NVAL` without
  waking on unread bytes alone. Its event has type `4`, `nbytes` 0 and the marked state including
  `0x4000` (`RDHUP`). A stock host refuses tags `3` and `4` with `EINVAL`.

Waffle's libc reads the state from a marked event in `poll`, `ppoll`, `select` and `pselect` (see
`docs/wasi-libc.md`). A stock Preview 1 host marks no event, and libc's `poll` keeps upstream's
mapping for its events. The Waffle command profile subscribes to `FD_STATE` when a descriptor
requests neither reads nor writes. A plain Preview 1 link never sends this tag.

## Guest pseudoterminals (TTY)

The kernel manages 32 pseudoterminal pairs per runtime.

- `runtime_proc.tty_openpt(flags: i32, out_fd: i32) -> i32`:
  Allocates a new locked pseudoterminal master, writes its descriptor number at `out_fd` (`u32 LE`),
  and returns `0` or `-errno`. Supported `flags` bits are `1` (`O_CLOEXEC`), `2` (`O_NONBLOCK`),
  `4` (`O_NOCTTY`), and one of `8` (`O_RDONLY`) and `16` (`O_WRONLY`), without which the descriptor
  reads and writes; other bits return `-EINVAL` (`-28`). The call returns
  `-EFAULT` for an invalid output address and `-ENOSPC` when no pair is free.

- `runtime_proc.tty_open_peer(master_fd: i32, flags: i32, out_fd: i32) -> i32`:
  Opens the slave peer of `master_fd`, writing the new descriptor number at `out_fd` (`u32 LE`)
  and returning `0` or `-errno`. Fails with `-EIO` (`-29`) while the pair is locked (`TIOCSPTLCK`),
  `-ENOTTY` when `master_fd` is no terminal, `-EIO` when it is one but no master, `-EBADF` for a closed descriptor, or `-EINVAL`
  for unknown `flags`, which are those of `tty_openpt`. Unless `O_NOCTTY` (bit `4`) or `O_WRONLY`
  is set, a session leader without a controlling terminal acquires the pair as its controlling
  terminal. On a descriptor that can only write, `TIOCSCTTY` returns `-EPERM` to everybody but root.
- `runtime_proc.tty_ioctl(fd: i32, request: i32, arg_ptr: i32) -> i32`:
  Executes Linux-generic terminal ioctls on a TTY master or slave descriptor:
  `TCGETS`, `TCSETS`, `TCSETSW`, `TCSETSF` (60-byte musl `struct termios`),
  `TIOCGWINSZ`, `TIOCSWINSZ` (8-byte `struct winsize`),
  `TIOCGPGRP`, `TIOCSPGRP`, `TIOCGSID`, `TIOCGPTN`, `TIOCSPTLCK`, `TIOCGPTLCK` (`0x80045439`,
  writes `1` while the pair is locked and `0` after unlocking; master only), `FIONREAD` (4-byte
  integer pointer),
  `TIOCSCTTY`, `TIOCNOTTY`, `TCFLSH`, `TCSBRK`, `TCXONC` (direct integer argument), and
  `TIOCGPTPEER` (direct `flags` integer; installs and returns the new slave fd `>= 0`).
  As on Linux, a PTY has no device to drain to: a `TCSBRK` drain returns at once, and written output
  stays queued, also while it is unread or stopped. `TCSETSW` and `TCSETSF` wait only for a slave
  write that is still blocked. Its bytes keep the settings they were written with, and `TCSETSF`
  drops the input once that write is done. `TCSETS` never waits.
  `FIONREAD` also reports unread bytes for pipes, FIFOs, sockets and
  inotify descriptors. A path-only descriptor gives `-EBADF`. An epoll
  descriptor gives `-EINVAL`. An unsupported request normally gives
  `-ENOTTY`. Success returns 0 or the new descriptor for `TIOCGPTPEER`.

| Ioctl numbers (hex) | Requests in order |
| --- | --- |
| `5401` through `5404` | `TCGETS`, `TCSETS`, `TCSETSW`, `TCSETSF` |
| `5409` through `540b` | `TCSBRK`, `TCXONC`, `TCFLSH` |
| `540e` through `5410` | `TIOCSCTTY`, `TIOCGPGRP`, `TIOCSPGRP` |
| `5413`, `5414`, `541b` | `TIOCGWINSZ`, `TIOCSWINSZ`, `FIONREAD` |
| `5422`, `5429`, `5441` | `TIOCNOTTY`, `TIOCGSID`, `TIOCGPTPEER` |
| `80045430`, `40045431`, `80045439` | `TIOCGPTN`, `TIOCSPTLCK`, `TIOCGPTLCK` |

`termios` has four u32 flags at 0, 4, 8 and 12 (input, output, control,
local), a line byte at 16, control characters starting at 17 and u32
input and output speeds at 52 and 56. `winsize` has four u16 fields,
rows, columns, pixel width and pixel height. A handler without `SA_RESTART`
can interrupt a waiting ioctl with `-EINTR`.

On either end `fd_fdstat_get` reports `FT_CHAR` (2). Use Preview 1
`fd_read` and `fd_write`. Duplicates and inherited descriptors share
`FDFLAG_NONBLOCK`. The `runtime_proc` calls `fd_kind`, `read` and `write`
return `-ENOSYS`.

The pseudoterminal namespace follows a Linux distribution's devpts mount (`gid=5,mode=620`):

- Opening `/dev/pts/N` checks the slave's mode first (`-EACCES`), then fails with `EIO` (29)
  while the pair is locked, as `TIOCGPTPEER` does. After the master's last close the name is gone:
  opening it fails with `ENOENT` (44), locked or not, also while a program still has the slave open.
- `/dev/pts` lists `ptmx` and the index of every pair from allocation until its master's last
  close, locked pairs included. Entries come in name byte order (`0`, `1`, `10`, `2`, …, `ptmx`).
- `/dev/pts/ptmx` is a clone node of `/dev/ptmx` (`5:2`) owned by root, group root, mode `0000`.
  Only root may open it, and an open allocates a new pair.
- Every slave, `/dev/ptmx` and `/dev/tty` belong to the tty group (gid `5`), by path and by
  descriptor. A slave belongs to the user that opened its master and starts at mode `0620`; group
  access to it goes by the tty group, never by the opener's group.
- `runtime_fs.path_filestat_set_mode` on `/dev/pts/N` and `runtime_fs.fd_filestat_set_mode` on a
  slave descriptor (`chmod`, `fchmod`) ask the kernel to change the slave's mode, keeping
  the low 12 bits of the unsigned mode. `/dev/console` reports its backing slave's owner and mode,
  so changing it by path or by descriptor changes that slave. Only the slave's owner or root may
  (`EPERM`, 63, otherwise); a caller outside the tty group cannot set `S_ISGID`. Terminal
  descriptors carry the mode-setting right for this. Changing the mode of
  `/dev/ptmx`, `/dev/tty` or another terminal fails with `EROFS` (69), by path and by descriptor.
  On a terminal, `chown` succeeds with both IDs set to -1 or when the owner leaves both IDs unchanged. Otherwise it fails with `EPERM`.

### Software output flow control

Waffle starts with `IXON` off. With it enabled, `VSTOP` (Ctrl-S) pauses output and `VSTART`
(Ctrl-Q) resumes it. Both keys work in canonical and noncanonical mode. They are consumed
after input stripping, before CR/LF mapping or signal keys. A zero setting disables that key.
START wins if both settings use the same byte. Quoting a key with `VLNEXT` makes it data.

A program can do the same with `tcflow` (`TCXONC`). Output that `TCOOFF` has stopped goes on only
with `TCOON`: no key starts it, and neither does a change of `IXON`. In the same way `TCOON` doesn't start
what a key has stopped. `TCIOFF` and `TCION` send the terminal's `VSTOP` or `VSTART` character to the
other side, after a write that is still blocked.

During a stop, the master can still read earlier output. A nonempty slave write blocks or returns
`EAGAIN`, and slave poll clears `POLLOUT`. Input continues. Echo waits in the same 32 KiB ring.
Master reads, `FIONREAD` and poll count only visible bytes. `TCOFLUSH` discards visible output
and keeps held echo for restart. `TCIOFLUSH` also clears input. Closing the last slave preserves
the stop across reopen. Closing the last master discards held echo and wakes blocked writers with
the usual hangup behavior.

Clearing `IXON` or receiving START releases held echo before later writes. With `IXANY` set,
ordinary unquoted input also resumes output, including an ignored CR. Signal keys are looked
for before CR/LF mapping, as on Linux, and before the ordinary restart. A signal resumes output even
without `IXANY`. It is sent at once, also when its echo doesn't fit: without `NOFLSH` the output that
the master has not read then makes way for the echo, and with `NOFLSH` the key is not echoed then.

Waffle keeps the earliest complete echoes that fit. Once a stopped feedback operation would
overflow the ring, Waffle omits that entire echo and further feedback until restart. Input
and editing continue. In a Linux PTY test with 80 lines of 1,024 input bytes each, both systems
delivered every line. Linux retained a later part of the echo, while Waffle retained the prefix.
Waffle processes input in order. If unread input fills the slave queue, a restart key behind
that input waits for a read or flush. Linux can look ahead for flow keys.

A program that types may look late or never. So the last 4 KiB of the ring are kept for its echo:
slave writes wait once 28 KiB are unread, and what is typed still shows behind that. Once the echo
has filled those 4 KiB too, input goes on and further echo is left out. Linux keeps as much. The page
always looks, so output there can take the whole ring, and a key waits for room, so nothing is
missing on the screen.

Input that nobody has read stays when `ICANON` is cleared and set again. The line that was being
typed then counts as finished, and further keys wait until there is room behind it.

`tcflush` counts from the side that calls it. On the master `TCIFLUSH` discards what the program has
printed, and `TCOFLUSH` the typed bytes that the terminal has not taken yet. What it has taken stays
readable for the program, as on Linux.

### Job control

Job control on controlling terminals follows POSIX semantics:

- With `ISIG` set, an enabled `VINTR`, `VQUIT` or `VSUSP` byte sends `SIGINT`, `SIGQUIT` or
  `SIGTSTP` respectively to the foreground process group. A zero setting (`_POSIX_VDISABLE`)
  disables that control. The signal byte stays out of the input record.
- `ECHO` controls whether the terminal echoes the signal byte. With `ECHOCTL` set, the default
  `VSUSP` byte (0x1a) echoes as `^Z`, and DEL configured as a signal byte echoes as `^?`.
  With `ECHOCTL` clear, the terminal echoes the byte itself. It adds no newline.
- `NOFLSH` preserves unread input, the line under edit and pending echo. With `NOFLSH` clear,
  a signal discards all three. The signal key itself still follows the echo settings. Bytes already
  available to the master, slave output among them, stay readable if the echo of the key fits behind
  them. Otherwise the signal discards them too, and the master reads the echo next. Linux discards
  unread slave output whether the echo fits or not.
- While output is running, Waffle commits pending echo at the end of each input pass.
  A single write can span several such passes, and one pass can process several writes.
  Within a pass, Waffle also commits after a complete input operation brings pending echo
  to at least 256 output bytes, or when `IMAXBEL` emits an overflow bell. These are Waffle
  rules. While stopped, these checkpoints protect held echo from a signal flush without
  making it readable. Linux can deliver a different prefix of a long echo before a signal.
- Background reads on a process's controlling terminal return `-EIO` when `SIGTTIN` is ignored or
  blocked or the process group is orphaned, and otherwise deliver `SIGTTIN` to the caller's process
  group (pausing until resumed or failing with `-EINTR` if `SIGTTIN` is caught).
- Background writes when `TOSTOP` is set, and background mutating terminal ioctls (`TCSETS*`,
  `TCFLSH`, `TCSBRK`, `TCXONC`, `TIOCSPGRP`), return `-EIO` for an orphaned process group and
  otherwise deliver `SIGTTOU` to the caller's process group (proceeding directly if `SIGTTOU` is
  ignored or blocked). On the master only `TCSETS*` does so, because both sides share the settings.
  `TIOCSPGRP` of an orphaned process group returns `-ENOTTY` instead, as on Linux.
- Closing the last PTY master sends `SIGHUP` and `SIGCONT` to the session leader. When the leader
  exits, the former foreground group gets both signals. Acquiring another controlling terminal
  clears the saved group. If the leader exits with a PTY still attached, its foreground group
  gets `SIGHUP`. A newly orphaned stopped group also gets `SIGCONT`.
- A process group becomes newly orphaned when its last member whose parent lives in a different
  process group of the same session exits or leaves the group. If the newly orphaned group contains
  at least one stopped logical process, the kernel sends `SIGHUP` followed by `SIGCONT` to
  the group.

## Descriptor flags and duplication

Each binding in a process's descriptor table carries a close-on-exec flag. It belongs to the
binding, not to the shared open description, so duplicates and other processes keep their own.

```text
runtime_proc.pipe2(out_ptr: i32, flags: u32) -> i32
runtime_proc.fd_dup(fd: u32, target: u32, flags: u32) -> i32
runtime_proc.fd_cloexec(fd: u32, mode: i32) -> i32
```

Flag bit 0 is close-on-exec.
`runtime_proc.dup(fd)` creates a binding without the flag. `pipe2` sets the flag on both ends
before it returns. The output is two u32 descriptors, read end then write end. Other `pipe2` flag bits return `-EINVAL` (`-28`).

On an anonymous pipe, `O_NONBLOCK` belongs to the open description of one end.
A change through `fcntl(F_SETFL)` or Preview 1 `fd_fdstat_set_flags` affects subsequent
calls through every duplicate and thread sharing that description. The other end keeps
its own flags. An empty read with a writer open or a write that cannot make progress on
a full pipe returns `EAGAIN` while the flag is set. Clearing it restores blocking for
subsequent calls. `fd_fdstat_set_flags` replaces only `APPEND` (1) and
`NONBLOCK` (4). Other bits are ignored. It requires an open descriptor,
with no separate set-flags right.

`fd_fdstat_get` writes 24 bytes. The type is at 0, the u16 flags at 2
and the u64 base and inheriting rights at 8 and 16. Rights describe
the open file. Read access sets `FD_READ` and `FD_READDIR`, write access
sets `FD_WRITE`, and a file with no position lacks `FD_SEEK` and
`FD_TELL`. The inheriting mask reports the full set. The kernel checks
open access, path traversal, inode permissions and mount restrictions.
It does not maintain a separate reducible set of rights on each binding.

A process has at most 1,024 descriptors, numbered 0 through 1,023.
The kernel has room for 4,096 open file descriptions across the runtime.
Duplicates share an open description. See [resource limits](#resource-limits).

`fd_dup(fd, target, flags)` returns the new descriptor number. The copy
shares the open file description and access mode, but does not inherit
preopen status. Bit 0 sets close-on-exec on the copy. Bit 1 selects
`EXACT`. Unknown bits give `-EINVAL` and a closed source gives `-EBADF`.

| Mode | Target and errors |
| --- | --- |
| Without `EXACT` | Take the lowest free descriptor at or above `target`. A nonzero target outside the soft `RLIMIT_NOFILE` limit gives `-EINVAL`. No free slot gives `-EMFILE` (-33). |
| With `EXACT` | Replace exactly `target`. A target outside the limit gives `-EBADF` (-8). An in-range target equal to `fd` gives `-EINVAL`. Libc handles `dup2(fd, fd)` itself. |

With a valid source and a soft limit of zero, `fd_dup(fd, 0, 0)` and
`dup(fd)` both return `-EMFILE`. Both start the search at zero.

A blocking read or write can outlive a change to the descriptor table.
Keep the descriptor open until the operation ends.

`fd_cloexec` mode `0` clears the flag, `1` sets it, and `2` returns it as `0` or `1`. Other
modes return `-EINVAL`, and a closed `fd` returns `-EBADF`.

The host's root preopen survives `exec`. Setting close-on-exec on that
binding succeeds but has no effect. Reading the flag still gives 0.
A duplicate is an ordinary binding with its own flag.

Use `path_open` or `path_open_mode` with oflags bit 64 to set close-on-exec as part of the open.
A separate call leaves a window in which another thread can spawn a child.

### The root preopen

A program that imports `fd_prestat_get` and not `runtime_fs.cwd_route` finds its files through
the root preopen. That is what wasi-libc, Rust's `wasm32-wasip1` and Go build. Such a program
has the root preopen however it was started, also when its parent has closed every
descriptor or has put another file at 3. The kernel looks right before the program begins. Unless
the preopen is among the open descriptors from 3 up to the first closed one, it opens the root at that
first closed number. Descriptors from the parent keep their numbers. If the preopen is missing and
there is no free number below the soft `RLIMIT_NOFILE` limit, or the kernel has no room for another
open file, the program begins without it.

These libraries ask `fd_prestat_get` for 3, 4 and so on, and stop at `EBADF`. So an open
descriptor from 3 on in front of a root preopen answers 0 with tag 1 and a name of length 0, and
`fd_prestat_dir_name` writes nothing for it. Any other descriptor that is not the preopen gives
`EBADF`, also 0, 1 and 2.

Tag 1 is Waffle's own extension: Preview 1 defines only tag 0, a directory. A library that looks for
preopens has to check the tag and go on to the next number when it isn't 0, as wasi-libc and Go do.

A program linked with Waffle libc and `waffle-process.o` leaves its paths to the kernel. It gets no
descriptor beyond those of its parent. A plain link of the same library looks for preopens itself,
so it gets the root preopen as well.

## Reopen an existing descriptor

Use `dup` for a second descriptor that shares the original offset and flags.
The separate `fd_reopen` import is unavailable.

### Descriptor path behaviour

See [process and device files](reference/procfs-devfs.md) for `/proc/self/fd`,
`/dev/fd` and the standard streams.

### Symbolic links

A browser worker running over the whole filesystem preopens the filesystem root as `/`. When
a process's `/` preopen opened the filesystem root (however its path is spelled), every
Preview1 path call resolves the way Linux does inside that namespace. Path arguments are still
relative to the directory descriptor they name. The decision is taken at guest entry, after
exec has installed the descriptors it keeps, and holds for the life of the process image even
if the guest later closes or renumbers the `/` preopen.

- An absolute link target names a path from `/`, so resolution restarts at the filesystem root.
- `..` climbs above the directory a call starts from, up to `/`, where it stays. A descriptor
  for a directory that has since been removed still climbs to the parent it had, as on Linux;
  names inside the removed directory return `ENOENT` (44).
- A lookup that follows more than 40 links returns `ELOOP` (32); 40 is allowed.
- `ENAMETOOLONG` (37) is for one pathname or link target of more than 4,096 bytes, or one name of
  more than 255. Links may be longer than that together, and may lead deeper than one pathname can.
- A name that is loaded when it is first looked up (`filesystem.registerLazyPaths`) is asked for where
  the lookup has come to. Any lookup that misses a name in a lazy directory waits for the loader and
  then looks again. Only then does it report the file missing or create it. Links have been
  followed by then, so the loader hears of the place that they lead to, one name after another.
  [Files awaiting content](vfs.md#files-awaiting-content) says which paths it is asked for.

- `path_readlink` returns the target exactly as written, or as much of it as there is room for. It fails with `EINVAL` when `buf_len` is 0, as Linux does.
- Calls that do not follow the last component leave a final link alone: `path_filestat_get` and
  `path_open` without the follow flag (`path_open` then returns `ENOTDIR`, 54, with
  `O_DIRECTORY`, as Linux's `do_open` does, and `ELOOP` otherwise), unlink, rmdir and rename. A
  trailing slash demands a directory, so stat, open and readlink follow a final link when the
  path ends in `/` (readlink of `link/` then returns `EINVAL`, 28), while unlink, rmdir and
  rename return `ENOTDIR` (54) for it.
- Calls that create their last component (`path_create_directory`,
  `path_create_directory_mode`, `runtime_fs.path_mkfifo`, `path_symlink` and the new name of
  `path_link`) do not follow it and return `EEXIST` (20) for any existing entry, including a
  file, a FIFO or a dangling link named with a trailing slash, as Linux's `filename_create`
  does. A missing name with a trailing slash is `ENOENT` (44) for every one of them except a
  directory, which `path_create_directory` creates. `path_link` looks its source up first, so a
  missing source is `ENOENT` (44) whatever the new name is. A `path_open` with `O_CREAT` of a name ending in `/` creates and follows
  nothing. Once its parents resolve it returns `EISDIR` (31) whatever the last component is,
  including `/dev/null` and the other virtual entries, except that a last component of `.` or
  `..` with `O_EXCL` returns `EEXIST` (20).
- For `path_open`, a path that reaches `/dev/null`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`,
  `/dev/fd/N` or `/proc/self/fd/N` through a link or `..`, from any directory, opens the same
  virtual entry as spelling that path out; a physical file at one of those paths never stands
  in for it. Lookups continuing below a directory descriptor's alias (`/dev/fd/N/name`) use
  that directory and its real parent, within the same 40-link budget.

### Files in `/etc`

The kernel creates missing [name service files](vfs.md#files-in-etc)
at startup. A saved volume keeps edits to these files.

## Process image replacement

### Start records

`runtime_proc.exec(ptr: i32, len: i32) -> i32` and `runtime_proc.spawn(ptr: i32, len: i32) -> i32`
take a record of little-endian 32-bit fields. Its length says which record it is: 12 bytes for `exec`,
36 bytes for `spawn`. A longer request is JSON, the form that Waffle libc 0.4.34 and older send.
Use the record in new programs.

| Offset | Field            | Meaning                                                                                                            |
| ------ | ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| 0      | `path`           | The program, a string that ends with NUL                                                                           |
| 4      | `argv`           | A list of string pointers that ends with 0, or 0 for none                                                          |
| 8      | `envp`           | The environment, a list of the same form                                                                           |
| 12     | `search_path`    | Directories to look in, separated by colons, or 0 when `path` names the file                                       |
| 16     | `actions`        | The newest of musl's `struct fdop` file actions, linked by `next`, or 0                                            |
| 20     | `signal_mask`    | The child's signal mask, a pointer to a u64, or 0 to keep the caller's                                             |
| 24     | `signal_default` | Signals that go back to their default action, a pointer to a u64, or 0                                             |
| 28     | `flags`          | `POSIX_SPAWN_RESETIDS` (1), `POSIX_SPAWN_SETPGROUP` (2) and `POSIX_SPAWN_SETSID` (128). Any other bit is `-EINVAL` |
| 32     | `process_group`  | The group for `POSIX_SPAWN_SETPGROUP`, or 0 for one of the child's own                                             |

`exec` ends after `envp`. The kernel copies the record, the lists and the strings before the call can
wait, so another thread cannot change them. A bad pointer gives `-EFAULT`. A program path over
4 KiB including its NUL gives `-ENAMETOOLONG`.

Each argument or environment entry can take up to 128 KiB including its NUL. Together, `argv`
and `envp` can take up to 2 MiB, counting the strings, their NULs and four bytes per string pointer.
Exceeding either limit gives `-E2BIG`. A JSON request is not measured this way. For a
[program with an adapter](guides/program-adapters.md) all that `spawn` adds counts too: its whole
request can take up to 4 MiB. One of up to about 128 KiB always has room. A longer one gives `-ENOMEM`
when the browser has no memory for it, or while such programs together have more than 16 MiB on its
way to the kernel.

C code finds both numbers in
[`waffle_limits.h`](../packages/waffle/kernel/abi/generated/waffle_limits.h) as `WAFFLE_ARG_MAX` and
`WAFFLE_ARG_STRING_MAX`. That header is made from the constants that the kernel checks, and a test
keeps it up to date. Take the numbers from there and not from this page.

`RESETIDS` has no effect. Requesting both a new group and a session
gives `-EPERM`. A negative group gives `-EINVAL`. The child begins its
session or joins its group before its file actions run. `spawn` returns the
pid once the child's program has started. If it cannot start, `spawn` returns the error and leaves
no child to wait for.

A successful `exec` never returns. The new image has the same PID and one
thread. An error before the change leaves the calling program in place.

#### File actions

The list begins at the newest action. Follow `next` to zero, then apply the
actions oldest first. Each node has a 28-byte prefix of 32-bit fields.

| Offset | Field |
| ---: | --- |
| 0 | Next node pointer |
| 4 | Unused by the kernel |
| 8 | Action number |
| 12 | Descriptor or target |
| 16 | Source descriptor for `dup2` |
| 20 | Libc open flags |
| 24 | Creation mode, low 16 bits |
| 28 | Start of the inline NUL-terminated path for `open` or `chdir` |

Actions are 1 close, 2 duplicate source onto target, 3 open at target,
4 change directory by path, 5 change directory by descriptor and 6 close
all descriptors from the given number up. An unknown action gives `-ENOSYS`.
The list has its own limits of 65,536 nodes and 2 MiB of path bytes,
excluding terminators. Exceeding either gives `-E2BIG`. The search path
can occupy 128 KiB including its NUL. A longer one gives `-ENAMETOOLONG`.
An empty executable path gives `-ENOENT`. A search skips candidates
that give `-ENOENT`, `-ENOTDIR` or `-EACCES`. If the search fails after
any permission denial, it reports `-EACCES`.

#### Scripts and startup errors

For a `#!` script the kernel examines the first 256 bytes. The interpreter
path must end within that window. The rest of the line up to byte 255
(exclusive), trimmed of spaces and tabs, is one optional argument. The
new vector holds the interpreter, that argument if present, the script
path and the old arguments starting at index 1. The environment stays
the same. A sixth script in the chain gives `-ELOOP`.

Guest startup errors use negative WASI numbers. The page's `start-failed`
code uses Linux numbers. See [the mapping](../packages/waffle/proc/start-errno.ts)
and [startup failures](troubleshooting.md#a-spawn-ends-with-start-failed).

#### Signals during a download

A program's file may still have to be downloaded (`filesystem.registerLazyPaths`), and `exec` then waits for it.
On Linux the file is on a disk, and only a fatal signal ends a wait for a disk. A download can take
far longer, so the user must be able to stop it. The same goes for a name that a loader brings. All calls follow one
rule while the page brings a file or a name: `exec` and `spawn`, `open`, `stat`, `access`, `readlink`,
`rename`, `unlink` and every other call that takes a path, and `ftruncate`:

- A handled signal runs its handler at once, during the download.
- The call then goes on waiting for the same download.
- It returns `-EINTR` only if a handler without `SA_RESTART` took `SIGINT`, `SIGTERM`, `SIGHUP` or
  `SIGQUIT`, the signals that ask a program to end. When several handlers ran, one of these is
  enough. A `pthread_cancel` that can act at the call ends it too.
- A guest without `__waffle_signal_dispatch` has no handler to run. Only a pending one of these four
  signals ends its wait. It stays pending, and the call returns `-EINTR`.

A call that ends so has changed nothing. For a `spawn`, no child is left, but files that its file actions have created
or emptied by then stay so.

Other waits of these calls keep their own rules. No handled signal ends a `stat`, an `open` or a `rename` that waits
for the disk. An `open` of a FIFO that waits for the other end fails with `EINTR` after any handler without
`SA_RESTART`, as on Linux.

The handler of a signal that comes while a call waits for the disk runs when that call is over, as on
Linux. A `read`, `write`, `pread` or `pwrite` in several steps would otherwise go on in another file when the handler
gives its descriptor to that one. A page that the disk has brought stays in memory until the call that waited for it has
had its turn. When only such pages stand in the way of another call, that one waits until these calls had their turn. Should the disk bring pages 1024 times in a row and the call still gets nowhere, it ends with what it has
moved, or with `ENOMEM` when that is nothing.

No other signal makes the call fail, with or without `SA_RESTART`. A shell's `SIGCHLD` handler, for
example, usually has no `SA_RESTART`, and `job & exec grep foo` must not fail because the job ended.
The same goes for a repeating `SIGALRM`, and for a program that opens a file while its child ends.

Before a handler runs, the runtime rolls the `exec` back, so a handler may change descriptors, leave
by `longjmp`, exit, or call `exec` itself. Each `exec` call holds on to its own download, so one
that a handler calls never ends the download of the call it interrupted. If both want the same file, they wait for one download, which stops only when both have let go.

### Descriptors and preopens across exec

Descriptors marked close-on-exec close when the image changes. Other
descriptors retain their open descriptions, offsets and file status flags.
Use `fd_prestat_get` to find a preopened directory.

### Typed wait results

```text
runtime_proc.waitid(idtype: i32, id: i32, options: i32, out: i32) -> i32

WaitIdResult (20 bytes, or 32 with WUSAGE, little-endian)
offset  0: i32 si_pid     child logical PID, or 0 when WNOHANG finds no ready child
offset  4: i32 si_code    CLD_EXITED (1), CLD_KILLED (2), CLD_STOPPED (5), CLD_CONTINUED (6), or 0
offset  8: i32 si_status  exit code (0..255), signal number, or 127/126 for START_FAILED
offset 12: i32 si_uid     child real UID, or 0 when si_pid == 0
offset 16: i32 si_signo   SIGCHLD (17), or 0 when si_pid == 0
offset 24: u64 cpu_time   with WUSAGE, nanoseconds including reaped descendants
```

`waitid` selects direct child processes by `idtype`: `P_ALL` (`0`, ignores `id`), `P_PID` (`1`,
positive `id`), or `P_PGID` (`2`, `id == 0` selects caller's live process group). `options`
requires at least one event bit from `WEXITED` (`4`), `WSTOPPED`/`WUNTRACED` (`2`), or
`WCONTINUED` (`8`), and optionally `WNOHANG` (`1`), `WNOWAIT` (`0x01000000`) and `WUSAGE`
(`0x02000000`); an empty event mask returns `-EINVAL` (`-28`). `WUSAGE` is
Waffle's own. It extends the result to 32 bytes with the child's [CPU time](#cpu-time), also for a
child that stopped or continued. `waitid` validates the whole result's span before scanning or
consuming. When a child matches but no event is ready, `WNOHANG` returns
`0` and clears the result fields. A signal handler interrupts a blocking
wait with `-EINTR` unless it has `SA_RESTART`. `WNOWAIT` leaves the
event available for the next wait. If no child matches, the call returns `-ECHILD`.
See [Linux waitid](https://man7.org/linux/man-pages/man2/wait.2.html) for the
distinction between peeking at a status and collecting it.

## Observing child startup

Check the return of `posix_spawn` and use `waitid` to learn how a child ended.
`start_status(pid)` and `release_start_status(pid)` ignore their argument and return zero. They do not report
launch progress. A page that starts a command gets a separate
[command result](process-observation.md).

## Jobs and signals

Use `kill(pid, sig)` for one process and `kill_group(pgid, sig)` for a
process group. Signal zero checks for a target and permission to signal it.
`probe_process(pid)` makes the same check. The kernel delivers Linux signals
1 through 31. Libc uses a separate thread signal for cancellation.
In this import `kill(0, sig)` selects the calling process. Use
`kill_group(0, sig)` for the caller's group. Without a booted system,
probing PID 1 with signal 0 succeeds. Sending it a signal gives `-EPERM`.
`kill(-1, sig)` requires a booted system (`-ENOSYS` otherwise). It
targets permitted processes other than the caller, PID 1 and the page.
If no target exists it returns `-ESRCH`. If targets exist but all deny permission,
this form still succeeds. For one PID or group, permission failure gives
`-EPERM`. `kill` and `kill_group` accept 0–31 and return `-EINVAL` for
other signals. Use `kill_group` for group addressing.

### Logical process stop and continue

`SIGSTOP` and `SIGKILL` cannot be caught, blocked or ignored.
A stopped process resumes on `SIGCONT`. A parent can request stop and
continue reports with `WSTOPPED` and `WCONTINUED`. A terminal sends
job-control signals to its [foreground group](guides/terminals.md#guest-job-control).

### Signal mask

Each thread starts with its creator's signal mask. Dispositions belong to
the process. A successful exec keeps the caller's mask and resets caught
dispositions. A fork child has no pending signals.

All these imports belong to `runtime_proc`. Bad spans return `-EFAULT`.
A signal set is a u64 with signal `n` in bit `n - 1`. The kernel tracks
signals 1–31 and libc cancellation (34). It ignores other mask bits.
`SIGKILL` and `SIGSTOP` cannot be blocked.

| `signal(number, mode)` | Meaning |
| --- | --- |
| 0, 1, 2 | Set default, ignore or handle. Changing `SIGKILL` or `SIGSTOP` gives `-EINVAL`. For `SIGCHLD` add `0x100` to suppress stop reports or `0x200` to reap automatically. |
| 3 | Raise in the calling thread. |
| 5 | Return the disposition, 0, 1 or 2. |
| 9 | End the process by this signal regardless of its disposition. Libc uses this for `SIGABRT`. |

For other numbers in 1–64 a disposition change succeeds without effect,
query returns default and raise gives `-ENOSYS`. Invalid numbers or modes
give `-EINVAL`. With number **zero**, mode 0 claims a handled signal
without a record, 4 checks for termination, 6 enters a critical section,
7 leaves it and 8 leaves and dispatches. Mode 8 returns 1 when the
interrupted call should restart, 0 otherwise. Libc adds `0x400` to mode
6 before `vfork`.

- `signal_mask(how, set, old)` writes the previous mask to `old` when
  nonzero. A null `set` only queries. Otherwise `how` is 0 to block,
  1 to unblock or 2 to replace. Add `0x100` (`NO_DISPATCH`) to defer
  handler dispatch on return. Other operations give `-EINVAL`.
- `signal_pending(out)` writes the caller's blocked pending set. Supply
  eight writable bytes. Both mask calls return 0 on success.
- `claim_signal(info)` validates 24 writable bytes before taking a signal.
  It returns the signal number or 0 if none is ready. Address 0 is a real
  destination. Delivery there overwrites the first 24 bytes of memory.
- `sigsuspend(mask, bytes)` uses the current mask for size 0 or reads
  eight bytes for size 8. Other sizes give `-EINVAL`. It restores the
  mask and returns `-EINTR` after a handler, even with `SA_RESTART`.
- `sigtimedwait(set, signal, info, time)` requires a nonzero set pointer
  and nonzero u32 signal output. It takes one requested signal, writes
  its number and returns 0. Only this call allows `info` to be null.
  A null `time` waits indefinitely. Otherwise give a relative 16-byte
  timespec (i64 seconds, i32 nanoseconds, four bytes padding). Negative
  seconds or nanoseconds outside 0–999,999,999 give `-EINVAL`. A zero
  duration polls. Expiry gives `-EAGAIN`, another handler `-EINTR`.
  Block the signals you plan to wait for. The wait excludes kill, stop
  and libc cancellation.

`claim_signal` selects an eligible signal sent to the calling thread
before one sent to the process. Within the thread's pending set, libc
cancellation (34) comes before signals 1–31. Otherwise the lowest
eligible number in the selected set wins. `sigtimedwait` also takes
thread signals first but excludes cancellation.

Both calls use the same six-word record. Even when directed to one
thread, `SIGPIPE` reports zero for both `code` and `pid`.

| Byte offset | Field | Value |
| ---: | --- | --- |
| 0 | `code` | -6 for thread delivery except `SIGPIPE`, a [child code](#typed-wait-results) for child notifications, otherwise 0 |
| 4 | `pid` | Own PID for code -6, child PID for a child notification, otherwise 0 |
| 8 | `status` | Child status, otherwise 0 |
| 12, 16, 20 | `val_lo`, `val_hi`, `overrun` | Zero |

### Masked poll

`runtime_proc.ppoll(in: u32, out: u32, nsubscriptions: u32, nevents: u32, sigmask: u32) -> i32`
is `poll_oneoff` under a temporary signal mask, which libc's `ppoll` and `pselect` need. The
first four arguments are `poll_oneoff`'s: the same subscription records, including the
`FD_STATE` and `FD_RDHUP` tags, and the same event records and readiness flags, from the same
code. `sigmask` points at an 8-byte set in the format of [`signal_mask`](#signal-mask), or is `0`.
The import takes Linux's name for the call it serves, like `epoll_pwait` and `sigtimedwait`; it
takes `poll_oneoff`'s records rather than `pollfd`, because libc's `poll` already builds them.

A null mask pointer keeps the current mask. With a temporary mask,
`ppoll` and `epoll_pwait` distinguish two cases.

- If handlers are already due and the new mask would block all their
  signals, the kernel runs those handlers before checking readiness.
  Cancellation at this point can return `-EINTR` even with a ready
  descriptor. Otherwise the call can continue to the readiness check.
- If the temporary mask unblocks a pending signal with a handler,
  the kernel reports ready events first and leaves the signal pending.
  If the call has to wait, the handler can interrupt it with `-EINTR`.

On return the kernel restores the original mask. With a
[signal dispatcher](#host-driven-signal-dispatch-and-syscall-restart),
a handler due at the final check runs after the kernel writes the
result. This final check also applies to calls without a temporary mask.

### Host-driven signal dispatch and syscall restart

The runtime calls `__waffle_signal_dispatch` for a guest that exports it.
Its `i32` result combines bit 1 (a handler ran), bit 2 (the handler
requested `SA_RESTART`) and bit 4 (cancellation forbids restart).
For restartable waits the first handler decides. Bit 4 overrides bit 2.
Preview 1 polls, `ppoll`, `epoll_pwait` and sleeps can return interruption even with `SA_RESTART`. A partial read or write returns the byte
count already transferred. Retrying the original write could duplicate bytes.
Compile with [the red zone disabled](guides/run-a-wasi-program.md#compile-a-guest)
so a handler can use the stack safely.

#### Handlers run before a call returns

On the main image and on secondaries, the kernel checks for a due handler as a system call
returns, whether it succeeded or failed. For example, a signal pending at the final check in
`path_filestat_get` can set a handler's flag before the program tests it after `stat`.
The kernel attempts delivery after writing the result. It neither repeats the call nor changes
the result to `EINTR`, with or without `SA_RESTART`. If a handler leaves with `siglongjmp`,
a descriptor the call opened stays open.

The check belongs to the import. A signal that arrives after it may wait until another
delivery point, even if libc has yet to return to the caller. That can be another import,
a wait or, on the main image, a checkpoint in guest code.

[Waffle libc](wasi-libc.md) can defer a delivery attempt while it holds a lock. For example,
`close` can hold the preopen lock across `fd_close`. Libc leaves the signal pending and retries
delivery after the outermost protected section releases its lock. The handler can then call
`close` itself or jump out without stranding the lock.

A handler can leave with `siglongjmp`. Applications must still account for
work the interrupted call already completed.

### Stack overflow

A guest's calls use the engine's stack for its Worker. The engine fixes that size when it starts the
Worker, and the `Worker` constructor has no option for it. A Bun Worker has about 4 MB, and neither
`resourceLimits.stackSizeMb` nor JavaScriptCore's `maxPerThreadStackUsage` raises it. How many calls
fit depends on the guest's frames and on how far the engine has optimised them, so the same guest
can fit in one run and not in another. The [measurements](benchmarks/README.md#guest-stack) show how
much that varies.

A guest that uses the stack up ends by `SIGSEGV`, status 139, with every thread of its process, as a
program does on Linux that has no alternate signal stack. Its own `SIGSEGV` handler does not run,
because there is no stack left to run it on. Nothing is written to the guest's stderr. This covers
the engine's stack only. A guest that overflows the shadow stack it keeps in linear memory is not
stopped.

### Process timers and interruptible sleep

Use `ITIMER_REAL` for `SIGALRM`. The POSIX `timer_create` family is unavailable.

- `runtime_proc.itimer_get(which: i32, out_ptr: u32) -> i32` and
  `runtime_proc.itimer_set(which: i32, new_ptr: u32, old_ptr: u32) -> i32`: read or arm/disarm
  `ITIMER_REAL` (`0`), writing/reading a 32-byte little-endian `waffle_raw_itimerval`
  (`interval_sec: i64`, `interval_usec: i64`, `value_sec: i64`, `value_usec: i64`). `ITIMER_VIRTUAL`
  (`1`) and `ITIMER_PROF` (`2`) return `-ENOTSUP`; other values return `-EINVAL`. `ITIMER_REAL`
  expiry delivers `SIGALRM`. A one-shot timer then reads zero. A null
  `new_ptr` disarms it and a null `old_ptr` skips the previous setting.
  Negative seconds or microseconds outside 0–999,999 give `-EINVAL`.
- `runtime_proc.clock_nanosleep(clockid: i32, flags: i32, req_ptr: u32, rem_ptr: u32) -> i32`:
  interruptible POSIX sleep (never auto-restarted by `SA_RESTART`)
  taking a 16-byte `waffle_raw_timespec` (`sec: i64`, `nsec: i32`, 4-byte pad). Supports
  `CLOCK_REALTIME` (`0`) and `CLOCK_MONOTONIC` (`1`), returning `-ENOTSUP` for CPU-time clocks
  (`2`, `3`) and `-EINVAL` for invalid clocks, flags other than `TIMER_ABSTIME` (`1`), or
  out-of-range timespecs. Relative sleeps hold one `CLOCK_MONOTONIC` deadline across spurious
  wakes and `SIGSTOP`/`SIGCONT` stops. The kernel validates both spans even
  for absolute sleeps. A bad remaining-time span gives `-EFAULT`.
  On `-EINTR` a relative sleep writes the time left to a nonzero `rem_ptr`
  after the wait returns. Time in a handler can count against the deadline.
  An absolute sleep never writes the remainder.
- `runtime_proc.eventfd(initval: i32, flags: i32) -> i32`: creates an `eventfd` kernel descriptor
  with initial uint32 counter `initval` and canonical wire flags (`1` `CLOEXEC`, `2` `NONBLOCK`,
  `4` `SEMAPHORE`). `read` requires at least 8 bytes (writing an 8-byte little-endian `uint64`);
  write one 8-byte counter at a time. `UINT64_MAX` gives `EINVAL`.
  A read clears the counter, or subtracts and returns 1 in semaphore mode.
  A read at zero or a write that would exceed `UINT64_MAX - 1` waits, or
  gives `EAGAIN` in nonblocking mode. `-ENFILE` when 128
  are open in the whole system.
- `runtime_proc.timerfd_create(clockid: i32, flags: i32) -> i32`: creates a `timerfd` kernel
  descriptor for `CLOCK_REALTIME` (`0`), `CLOCK_MONOTONIC` (`1`), or `CLOCK_BOOTTIME` (`7`,
  aliased to monotonic); alarm clocks (`8`, `9`) fail with `-EPERM` and unknown clocks or flags
  (`1` `CLOEXEC`, `2` `NONBLOCK`) fail with `-EINVAL`. `-ENFILE` when 64 are open in the whole
  system.
- `runtime_proc.timerfd_settime(fd: i32, flags: i32, new_ptr: u32, old_ptr: u32) -> i32`: arms or
  disarms a timer. `new_ptr` must point to 32 bytes. The interval at 0
  and first expiry at 16 are each an i64 second count, i32 nanoseconds
  and four padding bytes. Zero first expiry disarms. Flag 1 means absolute
  time. The kernel accepts bit 2 (`CANCEL_ON_SET`) but does not cancel on
  a clock change. Other bits or invalid times give `-EINVAL`. A nonzero
  `old_ptr` receives the previous setting in the same format.
- `runtime_proc.timerfd_gettime(fd: i32, curr_ptr: u32) -> i32` writes the remaining time and interval.
  Use the same 32-byte layout. Read at least eight bytes to collect a u64
  expiration count. If none is due the read waits or gives `EAGAIN` in
  nonblocking mode.

- `runtime_proc.signalfd(fd: i32, mask_ptr: u32, flags: i32) -> i32`: creates (`fd == -1`) or
  replaces the 64-bit signal mask (`fd >= 0`, preserving `O_NONBLOCK` and `O_CLOEXEC`) of a
  `signalfd` kernel descriptor using the 8-byte little-endian mask at `mask_ptr` (`SIGKILL` and
  `SIGSTOP` stripped) and canonical wire flags (`1` `CLOEXEC`, `2` `NONBLOCK`). `read` requires at least 128 bytes and returns
  exact 128-byte Linux `struct signalfd_siginfo` records claimed from the calling process's pending
  signals. The mask pointer must be nonzero. The record has 32-bit fields
  for signal at 0, code at 8, PID at 12 and child status at 40. Other
  bytes are zero. No pending match means wait or `EAGAIN` in nonblocking
  mode. A new signal object beyond the limit of 64 gives `-ENFILE`.

- `runtime_proc.pidfd_open(pid: i32, flags: i32) -> i32`: creates a descriptor for the process `pid`,
  which stands for that process also when its number is given to a later one. `poll` and `epoll`
  tell `POLLIN` once the process has ended, and also `POLLHUP` once its status has been collected or
  nobody can collect it any more. Preview 1 reads and writes give `EINVAL`.
  The descriptor starts with close-on-exec set. Clear it with
  `fd_cloexec(fd, 0)` to keep the descriptor across `exec`. The only
  accepted flag is `NONBLOCK` (2). `-EINVAL` for a `pid` below 1 or another
  flag, `-ESRCH` when there is no such process, `-ENFILE` when 64 such descriptors are open.
- `runtime_proc.epoll_create1(flags: i32) -> i32`: creates an `epoll` kernel descriptor with
  canonical wire flags (`1` `EPOLL_CLOEXEC`). Rejects unknown flags with `-EINVAL`. Direct `read`
  and `write` give `EINVAL` in Preview 1. `poll` observes non-consuming readiness of the interest list.
  `-EMFILE` when 64 are open in the whole system.
- `runtime_proc.epoll_ctl(epfd: i32, op: i32, fd: i32, event_ptr: u32) -> i32`: adds (`1`), deletes
  (`2`), or modifies (`3`) `(targetOfd, fd)` in `epfd` using the 16-byte wire `epoll_event`
  (`events: u32` at offset 0, `data: u64` at offset 8). `DEL` ignores the pointer.
  Adding an existing watch fails with `-EEXIST`. Changing or deleting a missing one
  fails with `-ENOENT`. Use `IN` (1), `OUT` (4), `RDHUP` (`0x2000`),
  `ONESHOT` (`0x40000000`) and `ET` (`0x80000000`). The kernel includes
  `ERR` (8) and `HUP` (16) automatically. Rearm a one-shot watch with
  `MOD`. `EXCLUSIVE` (`0x10000000`) is for `ADD` on a non-epoll target.
  It cannot combine with `ONESHOT` or `RDHUP`. Modifying an exclusive
  watch or watching the epoll itself gives `-EINVAL`. See [event limits](#event-limits).

- `runtime_proc.epoll_pwait(epfd: i32, events_ptr: u32, maxevents: i32, timeout_ns: i64, sigmask_ptr: u32, out_count_ptr: u32) -> i32`:
  waits for up to `maxevents` ready events (single-payload reply, 16 bytes per event), writing the
  delivered count to `*out_count_ptr` and returning zero or a negative errno.
  Use positive `maxevents` (`-EINVAL` otherwise). Reserve the full output
  array and a u32 count or get `-EFAULT`. Zero timeout polls. A negative
  timeout waits indefinitely. Expiry writes count 0. A handler ends
  a blocked wait with `-EINTR` even with `SA_RESTART`. A nonzero mask
  points to eight bytes in [signal set format](#signal-mask).
  Each call returns at most 512 events. Call again for the rest.
  Supports level-triggered, interest-keyed `EPOLLET`, `EPOLLONESHOT`, `EPOLLRDHUP`, nested `epoll`,
  and an optional temporary signal mask. See [masked poll](#masked-poll)
  for when handlers run before the first readiness check. On normal
  return, including an error, the kernel restores the caller's mask.
  A `siglongjmp` out of a handler skips that restore.
  See [descriptor link text](reference/procfs-devfs.md#descriptor-link-text)
  for their names under `/proc`.

With `SEEK_SET`, `SEEK_CUR` or `SEEK_END`, `fd_seek` returns position zero
on `eventfd`, `timerfd` and `epoll` descriptors. On `signalfd` and `inotify`
descriptors it returns `ESPIPE`, where Linux returns zero. An invalid origin
gives `EINVAL`.

### Event limits

All programs in one runtime share these limits. A duplicate descriptor
refers to the same object.

| Object | Limit |
| --- | ---: |
| `eventfd` counters | 128 |
| `timerfd` timers | 64 |
| `signalfd` objects | 64 |
| Process descriptors from `pidfd_open` | 64 |
| `epoll` instances | 64 |
| Watches across all `epoll` instances | 2,048 |
| Watches on one `epoll` instance | 32 |
| `inotify` instances | 256 |
| File watches across all `inotify` instances | 16,384 |

The 32-watch limit counts incoming watches. An epoll instance can monitor
more than 32 files. If 32 watches already point to it, another `ADD`
fails with `EINVAL`. The shared pool of 2,048 watches can fill first
(`ENOSPC`). As on [Linux](https://man7.org/linux/man-pages/man2/epoll_ctl.2.html),
a cycle or a chain longer than five instances fails with `ELOOP`.
When a socket has more than 256 watches, `connect` returns `ENOBUFS` and
changes nothing. Watches added while that call waits do not prevent
`shutdown` from canceling it.
File watches also need space in the pool shared with pipes.
Read [inotify](#watching-files-with-inotify) for queue overflow and record sizes.

### Leaving a guest

`proc_exit`, a fatal signal and a successful `exec` end the current image.
A new image after `exec` keeps the process ID.

### Stop polling

Prepared code checks for signals at checkpoints inserted by Wafflify.
A suspended program can also wake for a signal. No application polling
loop is required. See [program preparation](contributor/wafflify.md).

## Process collection and reuse

A parent waits for a child by PID or process group. An exit remains
available until a consuming wait or automatic reaping. A PID can be
reused. An open `pidfd` keeps referring to the original process.

The page waits for a whole command tree by default. See
[when the first process ends](guides/run-an-installed-command.md#when-the-first-process-ends).

## Mixed notification waits

Use `poll_oneoff`, [`ppoll`](#masked-poll) or `epoll_pwait` to wait on
several descriptors. A blocked program can yield its Worker to another program.

## Memory group imports

`runtime_shm` imports return `ENOSYS`, so programs share no linear memory with
each other. They can share the bytes of a file with a [mapping](#shared-mappings).
Threads of one process share linear memory. See [threads](#threaded-program-imports).

## Network and preview

Programs share the runtime's loopback network. The page can discover
[listeners](network.md#listener-snapshots) and [route a preview](preview.md)
to one of them. For external connections, see [outbound egress](#outbound-egress).

### Preview 1 launch sockets

There is no page API to inject a socket into a launch. Link the
[Waffle C library](wasi-libc.md) and open a socket from the program.

## Compatibility

Consumers pin the exact runtime build in their dependency and lockfile. Host compatibility is a separate package-metadata check, not a comparison of package versions or build identities.

The native-return execution-observation contract requires `waffleHostInterface` 2.
The 88-byte length-checked extended filestat cutover (`fd_filestat_ext`, `path_filestat_ext`,
removing the 80-byte `*_get_ext` imports) and `path_access` require `waffleHostInterface` 5.
The 96-byte extended filestat, which adds a character device's number, requires
`waffleHostInterface` 7.
Prepared programs from wafflify revision 5 require `waffleHostInterface` 8. Compact captures,
grouped region stubs, per-exit sizing and the choice of outline when a target cannot be met
change `process()` output.
Prepared programs from wafflify revision 6 require `waffleHostInterface` 9. Dropping rewind-body
branch hints and collapsing nonempty, gap-free uniform `route()` tables change `process()` output.
Prepared programs from wafflify revision 7 require `waffleHostInterface` 10. Continuation ABI 2
defers lazy rewind copies out of `main.wasm` into an on-demand companion module synthesized from
`main`'s normal bodies and its `wafflify.rewind_map` custom section.
Prepared programs from wafflify revision 8 require `waffleHostInterface` 11. Checking for a signal
only in loops, once on every circle of calls and where many calls hang under a function, and filling
and copying large ranges in pieces of 1 MiB, change `process()` output.
Bundle the page and Workers from the same runtime build.

Installable Waffle packages also carry a positive safe integer named `waffleHostInterface` in
their `package.json`. The runtime package provides the integer, and every family requires one. A
family is released only against a runtime whose integer equals its own. Program release scripts in
`waffle-computer/build-recipes` (and the shared manifest checker in
`packages/waffle/tooling/host-interface.ts`) refuse missing, malformed, non-positive, non-safe and
mismatched values, so every published `waffle-program-release/7` catalog records the
`runtime.waffleHostInterface` integer of the runtime it was qualified with.

The loader checks imported names and signatures. A matching signature
cannot establish that both sides agree about the contents of a record.
Use programs qualified for the runtime you ship.

The integer covers the guest imports and public family modules that a family can observe. This
includes Preview 1, `runtime_fs`, `runtime_proc`, `runtime_shm`, the filesystem and process services, the loopback network, and the public program, search, and adapter entries of
`@waffle-os/runtime`. It covers signatures, results, errors, readiness, ordering,
authority, revocation, and lifetime rules.

Package versions, source commits, URLs, archive hashes, transformer inputs, producer receipts,
and artifact hashes remain integrity evidence. They do not substitute for
`waffleHostInterface`. A runtime implementation can change without an interface bump when the
observable contract stays compatible. Increase the integer monotonically when an old family cannot safely run on
the new contract. The integer counts breaking changes only. Adding a guest import or module export
never bumps it, even when a family starts calling the addition; an older runtime refuses that
guest as an unknown import, or fails to link that module import. A family's required integer
changes only when it is released or rebound for a runtime with a new integer. A removed export,
changed signature, or incompatible result, error, readiness, authority, or lifetime rule does
when a family can depend on it: a guest import any family calls, or a module export a family
imports. Published program releases are built in `waffle-computer/build-recipes`, and the kernel's
tests run them on the local kernel, so a changed export that no family imports
does not require a bump, provided every existing guest call keeps its meaning. Replacing `FileSystem.setMtime` with `setTimes` and adding
times to `FileStat` was such a change, and the Preview 1 time calls now do what their arguments
always asked for.

Historical npm-packaged families declared `"@waffle-os/runtime": "*"` for package-manager placement
only, without asserting a compatibility range; published `waffle-program-release/7` catalogs from
`waffle-computer/build-recipes` instead record `runtime.waffleHostInterface` and `wafflify.revision`
in `catalog.json`, and release qualification enforces exact integer equality against the pinned
`@waffle-os/runtime` release independently of npm peer ranges.

### Records in guest memory

A record the kernel writes into guest memory never grows under the same import name, and a field
never changes its meaning there. A program reserves the size its libc declared when it was built,
often on the stack, and the kernel can't tell which size that was: every byte beyond it overwrites
something the program still uses. New data goes into a field that is always zero in that record, or
the program asks for the longer record, with a length argument, an option bit or a new import name.

## Byte pathnames

WASI Preview 1 pathname operations (`path_open`, `path_filestat_get`, `path_filestat_set_times`,
`path_create_directory`, `path_remove_directory`, `path_unlink_file`, `path_rename`, `path_link`,
`path_symlink`, `path_readlink` and `fd_readdir`) preserve non-UTF-8 bytes.
A slash separates components. Names cannot contain a NUL byte.
The page uses UTF-8 with low surrogates for invalid bytes. For example,
raw byte `0xff` has the spelling `"\uDCFF"`. The page rejects a second
spelling of the same bytes with `EINVAL`.

## Inode permission query

Use `path_filestat_ext` for the mode and numeric owner, and `path_access`
to check the caller's access. `path_permissions_get` is unavailable.

## Inode mode mutation

The browser Waffle WASI adapter exposes two `runtime_fs` imports for changing regular-file and
directory permission modes. Both return zero on success or a positive WASI errno on failure.

```text
runtime_fs.path_filestat_set_mode(dirfd: u32, path_ptr: u32, path_len: u32, lookupflags: u32, mode: u32) -> i32
runtime_fs.fd_filestat_set_mode(fd: u32, mode: u32) -> i32
```

Both imports update the target inode's mode and `ctime`. Changes apply to the inode shared by
hard links and open descriptors, including retained unlinked files. Files and directories accept
all mode bits within `07777`, as on Linux. On a writable mount, only the inode owner or root can change its
mode, even when the inode denies writes. See [inode policy](permissions.md).

`path_filestat_set_mode` reads `LOOKUPFLAGS_SYMLINK_FOLLOW` in bit 0 and ignores other bits. Setting it follows
a final symbolic link. Zero leaves a final link unfollowed unless the path ends in `/`, which
requires a directory. Pathnames must be nonempty and free of NUL bytes; non-UTF-8 bytes are
preserved as raw POSIX bytes. Traversal
checks ancestor search permissions and follows the adapter's [symbolic link rules](#symbolic-links).
An address outside guest memory fails with `EFAULT`.

## Libc profile imports

Waffle's shared libc (see `docs/wasi-libc.md`) reaches system information, creation modes,
the process umask and inode ownership through these `runtime_fs` imports. Except for `cwd_route`, each returns zero or a positive WASI errno.
Only a command linked with `waffle-process.o` imports them; a stock link imports Preview 1
alone, and the process Worker loads the code that serves the profile only for a program that
imports it.

```text
runtime_fs.nprocessors(count_ptr: u32) -> errno
runtime_fs.uname_release(buf_ptr: u32, capacity: u32) -> errno
runtime_fs.fd_statfs(fd: u32, buf_ptr: u32, buf_len: u32) -> errno
runtime_fs.path_statfs(dirfd: u32, lookupflags: u32, path_ptr: u32, path_len: u32,
  buf_ptr: u32, buf_len: u32) -> errno
runtime_fs.sysinfo(buf_ptr: u32, buf_len: u32) -> errno
runtime_fs.umask(mask: u32, previous_ptr: u32) -> errno
runtime_fs.path_open_mode(dirfd: u32, dirflags: u32, path_ptr: u32, path_len: u32, oflags: u32,
  rights_base: u64, rights_inheriting: u64, fdflags: u32, mode: u32, fd_ptr: u32) -> errno
runtime_fs.path_create_directory_mode(dirfd: u32, path_ptr: u32, path_len: u32, mode: u32) -> errno
runtime_fs.path_mkfifo(dirfd: u32, path_ptr: u32, path_len: u32, mode: u32) -> errno
runtime_fs.path_truncate(dirfd: u32, path_ptr: u32, path_len: u32, size: u64) -> errno
runtime_fs.fd_filestat_ext(fd: u32, buf_ptr: u32, buf_len: u32) -> errno
runtime_fs.path_filestat_ext(dirfd: u32, lookupflags: u32, path_ptr: u32, path_len: u32,
  buf_ptr: u32, buf_len: u32) -> errno
runtime_fs.path_access(dirfd: u32, path_ptr: u32, path_len: u32, amode: u32,
  lookupflags: u32) -> errno
runtime_fs.chdir(path_ptr: u32, path_len: u32) -> errno
runtime_fs.fchdir(fd: u32) -> errno
runtime_fs.cwd_route() -> i32
runtime_fs.getcwd(buf_ptr: u32, capacity: u32, used_ptr: u32) -> errno
runtime_fs.fd_get_seals(fd: u32, out_seals_ptr: u32) -> errno
runtime_fs.fd_add_seals(fd: u32, seals: u32) -> errno
runtime_fs.mmap_shared(op: i32, fd: i32, offset: i64, length: u32, prot: u32, old: u32,
  old_length: u32, copy: u32, twin: u32, capacity: u32, out: u32) -> errno
```

The five `sem_*` imports are in [Named semaphores](#named-semaphores).

`nprocessors` writes the kernel's CPU count as a little-endian u32. The kernel reports the host's
`navigator.hardwareConcurrency`, from one to sixteen processors, regardless of current occupancy. Both
`sysconf(_SC_NPROCESSORS_ONLN)` and `sysconf(_SC_NPROCESSORS_CONF)` use this count.
`uname_release` writes `6.18.0-waffle` followed by a NUL. It returns `ERANGE` if
the buffer cannot hold both. Each call checks its entire output span first and returns
`EFAULT` for a span outside guest memory. Errors leave the output untouched.

See [procfs](vfs.md#proc) for the same information from a guest.

The kernel keeps one live umask per process. `umask` replaces it with `mask & 0777`
and writes the previous mask as a u32 at `previous_ptr`. Every thread of the process shares the
mask. A spawned child starts with its parent's mask at the moment of the spawn, and exec keeps
it, including after a failed exec. A root process starts with `022`.

`path_open_mode` and `path_create_directory_mode` are Preview 1's `path_open` and
`path_create_directory` with a requested mode. The kernel sets the mode as it creates the inode.

- the permission bits are `mode & 0777 & ~umask`;
- a file never gets set-user-ID, set-group-ID or sticky bits from the request;
- a directory keeps a requested sticky bit, and gets set-group-ID only when its parent has it,
  together with the parent's group.

Both `path_open` and `path_open_mode` use `CREAT` (1), `DIRECTORY` (2),
`EXCL` (4), `TRUNC` (8) and the following four extensions. In the base
rights, `FD_READ` (2) or `FD_READDIR` (16384) requests read access.
`FD_WRITE` (64) or write intent requests write access. The inheriting
mask is ignored. The output is one u32 descriptor.

- `O_NOCTTY` (16) prevents acquisition of a controlling terminal.
- Write intent (32) requests write access even without the write right.
  An existing directory opened with write intent fails `EISDIR` in the same lookup.
- Close-on-exec (64) installs the new descriptor with `FD_CLOEXEC`, including on read-only opens.
  Reopening a descriptor alias sets the flag on the new binding independently of the source.
- `O_PATH` (128) opens a [path-only descriptor](#path-only-descriptors).

Both imports apply `O_PATH` first. It drops `O_CREAT`, so
`O_PATH | O_CREAT | O_DIRECTORY` can open an existing directory.
Without `O_PATH`, combining `O_CREAT` and `O_DIRECTORY` gives `EINVAL`
before lookup. For an ordinary directory name without a trailing slash,
`O_CREAT` gives `EISDIR` if the directory exists. Adding `O_EXCL` gives
`EEXIST` instead.

An existing file keeps its mode. A creation through a dangling final symbolic link gives the
target the requested mode. The open that creates a file gets the access it asked for whatever the
new mode is; the kernel's one open decides whether it created the file, so an entry that appears
or disappears during the call is either opened as an existing file or replaced by the caller's.

`path_mkfifo` is POSIX `mkfifo`: it creates a FIFO at a relative pathname from `dirfd`, with permission bits `mode & 0777 & ~umask`. Set-user-ID,
set-group-ID and sticky bits in the request are dropped, and `chmod` can set them later. It reports
errors in Linux's order: a walk error, then `EEXIST` for any existing entry (a dangling symbolic
link included, never followed), then `ENOENT` for a trailing slash, then `EROFS` for a read-only
mount, then `EACCES` without write and search permission on the parent.

`path_open`, `path_open_mode` and spawn open actions can open a FIFO
by name. Without `O_PATH`, `O_CREAT | O_EXCL` on an existing FIFO gives
`EEXIST` and `O_DIRECTORY` alone gives `ENOTDIR`. With `O_PATH` the
descriptor names the FIFO without joining either end of the pipe.

| FIFO access | Blocking | With `O_NONBLOCK` |
| --- | --- | --- |
| Read only | Wait for a writer | Open even without a writer |
| Write only | Wait for a reader | Fail with `ENXIO` if there is no reader |
| Read and write | Open immediately | Open immediately |

A handler interrupts a waiting open with `EINTR` unless the first handler
requests `SA_RESTART`. A job stop suspends the process during the wait.
Across `exec`, `spawn` and `fork`, inherited ends share the same open file
description. Changing `O_NONBLOCK` through `fd_fdstat_set_flags` affects
all duplicates. `fd_filestat_get` reports the FIFO's inode. Seeking gives
`ESPIPE`.

A read-only mount allows a FIFO open. When opening a FIFO for I/O,
`O_TRUNC` requires write permission but leaves the pipe contents intact.
Truncating one by name gives `EINVAL` before checking write permission
and without opening it.

`path_truncate` is POSIX `truncate`: it sets the size of the file a relative pathname from `dirfd`
names, following a final symbolic link, without opening it. A size of 2^63 or more, a negative `off_t`, fails `EINVAL` before
the name is looked up, as in Linux's `do_sys_truncate`; wasi-libc's `truncate` already refuses a
negative length. As Linux's `vfs_truncate`, a directory fails `EISDIR` and any other non-regular
file `EINVAL`. The kernel then decides the rest in Linux's order: a read-only mount fails
`EROFS`, a missing write permission `EACCES`, and a size above the largest file `EFBIG`. The name
is looked up as an open looks it up, descriptor and device names first: `/dev/fd/N`,
`/proc/self/fd/N` and `/dev/stdin`, `/dev/stdout` and `/dev/stderr` name the inode behind
descriptor N, checked against that inode's permission rather than the descriptor's access mode;
`/dev/null` and a terminal fail `EINVAL`, and ordinary files follow their access checks. No descriptor is
taken or closed, so the caller's record locks stay and a full descriptor table does not refuse it.

Preview 1's own `path_open` and `path_create_directory` request `0600` for files and `0700` for
directories, and the umask applies to them. A program linked without the profile therefore
creates private files and directories: `mkstemp` and `mkdtemp` get `0600` and `0700` or less,
never more.

The extended filestat is 96 bytes: the 64-byte Preview 1 record, four little-endian u32 words,
a little-endian u64 512-byte block count and a little-endian u64 device number. Preview 1's own
record and its padding are unchanged. `fd_filestat_ext` and `path_filestat_ext` require
`buf_len == 96`; any other length returns `EINVAL` without writing any destination byte.

| Offset | Field    | Meaning                                                                                                                                                                                                   |
| ------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | filestat | The [Preview 1 filestat](#preview-1-imports)                                                                                                                                                                                      |
| 64     | flags    | Bit 0: `mode` is set. Bit 1: `uid` and `gid` are set. Bit 2: `blocks` is set. Bit 3: a FIFO. Bit 4: `rdev` is set                                                                                         |
| 68     | mode     | Permission, set-id and sticky bits (`07777`)                                                                                                                                                              |
| 72     | uid      | The inode's owner                                                                                                                                                                                         |
| 76     | gid      | The inode's group                                                                                                                                                                                         |
| 80     | blocks   | 512-byte blocks in those 4096-byte pages of a regular file that are there, else 0. A hole has none, but may count while only the disk knows of it.  |
| 88     | rdev     | A character device's number in musl's `dev_t` layout, which `major()` and `minor()` decode                                                                                                                |

Preview 1 has no FIFO filetype, so the Preview 1 record of a FIFO or a pipe descriptor reports
filetype 0 (unknown), and the extended filestat sets bit 3 (`FILESTAT_EXT_FIFO`), so the libc
profile's `fstat` of a pipe reports `S_IFIFO`, as Linux's does. A directory entry for a FIFO
reports filetype 0 (unknown) too, so wasi-libc's `readdir` stats the entry and reports `DT_FIFO` from
the extended filestat. A Unix socket's entry reports filetype 6 (`SOCKET_STREAM`), which `readdir`
reports as `DT_SOCK`, as it does filetype 5 (`SOCKET_DGRAM`).

### Filesystem and system statistics

`fd_statfs` and `path_statfs` are Linux's `fstatfs` and `statfs`. Each writes musl's wasm32
`struct statfs`, 88 little-endian bytes, and requires `buf_len == 88`; any other length returns
`EINVAL` without writing any destination byte. A span outside guest memory returns `EFAULT`.

| Offset | Field       | Meaning                                                                  |
| ------ | ----------- | ------------------------------------------------------------------------ |
| 0      | `f_type`    | The filesystem's magic number (below)                                    |
| 4      | `f_bsize`   | Block size in bytes                                                      |
| 8      | `f_blocks`  | u64 total blocks                                                         |
| 16     | `f_bfree`   | u64 free blocks                                                          |
| 24     | `f_bavail`  | u64 blocks free to an unprivileged process                               |
| 32     | `f_files`   | u64 total inodes, or 0 where their number has no limit of its own        |
| 40     | `f_ffree`   | u64 files that still fit, or 0 there too                                 |
| 48     | `f_fsid`    | Two u32 words, always 0                                                  |
| 56     | `f_namelen` | Longest file name, 255                                                   |
| 60     | `f_frsize`  | Fragment size, equal to `f_bsize`                                        |
| 64     | `f_flags`   | `ST_VALID` (`0x20`) alone, also for a volume that programs can only read |
| 68     | spare       | Zero, with the padding to 88 bytes                                       |

The volume that holds the inode answers:

- a volume in memory reports `TMPFS_MAGIC` (`0x01021994`) and its limit in 4096-byte blocks. `/dev` is
  one, and so are the names in `/dev/pts`, where Linux says devpts. Beside a saved root it also reports how
  many files [all volumes in memory may have together](vfs.md#mounts);
- a saved volume reports `0x46464157` (the bytes `WAFF`) and
  [its room](storage.md#room-on-the-disk) in 4096-byte blocks;
- `/proc` reports `PROC_SUPER_MAGIC` (`0x9fa0`) with zero counts.

`path_statfs` takes `path_filestat_ext`'s arguments. `lookupflags` bit 0 follows a final symbolic
link. Other bits are ignored. A followed
descriptor name such as `/proc/self/fd/N` or `/dev/fd/N` reports what `fd_statfs` reports for
descriptor N. A lazily provided path is materialized before the kernel answers, as for
`path_filestat_ext`.

`fd_statfs` requires an open descriptor. A file or directory reports its filesystem as
`path_statfs` does. A descriptor with no inode reports the pseudo filesystem Linux gives its kind,
with zero counts: a pipe `PIPEFS_MAGIC` (`0x50495045`), a
socket `SOCKFS_MAGIC` (`0x534f434b`), and an event, timer, signal or epoll descriptor
`ANON_INODE_FS_MAGIC` (`0x09041934`). A FIFO opened by name reports the filesystem that holds the
FIFO. An open terminal, of either side, reports `DEVPTS_SUPER_MAGIC` (`0x1cd1`) with zero counts. The
null device reports `/dev`.

`sysinfo` writes a 64-byte little-endian record. It reports uptime in seconds
rounded up at offset 0, three load averages with 16 fractional bits at
offsets 4, 8 and 12, and the task count at offset 40. The memory fields
are fixed. Total and free RAM at offsets 16 and 20 each report 1,048,576
units of 4,096 bytes. The unit is at offset 52. Other fields are zero.
Neither this result nor [procfs](reference/procfs-devfs.md#system-files)
measures the memory available to the browser.

### Path-only descriptors

With `O_PATH` (128), `path_open` and `path_open_mode` name an inode without
opening it for I/O. Only `O_DIRECTORY`, the lookup's `SYMLINK_FOLLOW` flag
and close-on-exec keep their meaning. The kernel ignores `O_CREAT`, `O_EXCL`,
`O_TRUNC`, write intent, `O_NOCTTY`, `fdflags` and `mode` before checking
other flags. This makes `O_PATH | O_CREAT | O_DIRECTORY` valid. The kernel
resolves the name in one walk with the ordinary [descriptor path rules](#descriptor-path-behaviour)
for directories (search permission on each ancestor, `..` at a rooted root stays there) and
checks no permission on the inode itself, so a mode-`0000` file opens. It opens no driver: a FIFO
does not wait for a partner, `/dev/ptmx` allocates no terminal, a device, terminal or socket is
not opened, and nothing is truncated. Without
`SYMLINK_FOLLOW`, a final symbolic link gives a descriptor for the link itself. `O_DIRECTORY` on
anything but a directory fails `ENOTDIR` (54).

Use a path-only descriptor for file metadata or as the directory of a
relative lookup. It is not open for reading or writing data.
A descriptor opened on a symbolic link with `O_NOFOLLOW` can supply
the link target to `path_readlink` with an empty path.

### File identity

The Preview 1 record's `dev` names the filesystem that holds the inode, and `ino` the inode
within it, so two names are the same file only when both match, as on Linux. Compare both fields. See
[the mount table](vfs.md#mounts) for which directories share a volume.

Every devfs device, such as `/dev/null`, `/dev/zero`, `/dev/urandom` or a terminal, reports
filetype 2 (`CHARACTER_DEVICE`) in `fd_fdstat_get`, `fd_filestat_get`, `path_filestat_get` and its
directory entry. Duplicates, sibling threads and processes that inherit the descriptor see the same
type. The device type alone does not make a descriptor a terminal.

`fd_seek` and `fd_tell` on `/dev/null`, `/dev/zero` and `/dev/full`
return position zero. A seek accepts a signed offset with any valid origin. An invalid origin
returns `EINVAL`. Both `write` and `pwrite` to `/dev/full` fail with `ENOSPC` even for zero
bytes. Preview 1 represents a zero-byte call with one empty vector. With no vectors or
several empty vectors, `fd_write` and `fd_pwrite` on this device return zero bytes without
calling the driver.

Every VFS inode sets bit 2 (`FILESTAT_EXT_BLOCKS`) with its 512-byte block count (0 for empty
regular files and non-regular VFS inodes). A descriptor with no inode, such as a pipe, terminal
stream or socket, reports zero words, and flags zero apart from a pipe's bit 3 and a character
device's bit 4. The null device without devfs also sets bit 0 (`FILESTAT_EXT_MODE`) with mode
`0666`, as devfs's `/dev/null` does. The rights, lookup flags and errors are those of
`fd_filestat_get` and `path_filestat_get`.

Every character device sets bit 4 (`FILESTAT_EXT_RDEV`) with the number Linux gives it, so libc's
`st_rdev` tells two devices apart. GNU `cmp` and `diff` treat two character devices with the same
`st_rdev` as one file, and `cmp` stays quiet when its output is `/dev/null`.

| Device                                         | Number (major:minor) |
| ---------------------------------------------- | -------------------- |
| `/dev/null`, and the null device without devfs | 1:3                  |
| `/dev/zero`                                    | 1:5                  |
| `/dev/full`                                    | 1:7                  |
| `/dev/random`                                  | 1:8                  |
| `/dev/urandom`                                 | 1:9                  |
| `/dev/tty`                                     | 5:0                  |
| A terminal with no pseudo-terminal behind it   | 5:1 (the console)    |
| `/dev/ptmx`                                    | 5:2                  |
| `/dev/pts/N`                                   | 136:N                |

`path_access` checks existence (`F_OK`, 0), execution (1), writing (2)
and reading (4). Unknown access bits or lookup bits other than follow (1) give `EINVAL`. See [file permissions](permissions.md).

Only programs built with Waffle libc 0.4.34 or older call `cwd_route()`. It always returns 1,
so they leave their paths to the kernel too. Relative paths with
`AT_FDCWD` (signed -2) start at the current directory. Absolute paths
start at the root. `chdir` and `fchdir` change the working directory.
`getcwd` writes the path bytes without a terminator and their length to
`used_ptr`. A buffer too small gives `ERANGE` and still reports the required byte count.

### File seals and mappings

`memfd_create(name_ptr, name_len, flags, out_ptr)` opens a new file in memory that has no name in
any directory. A name has at most 249 bytes. `fd_get_seals(fd, out_ptr)` writes the file's seals,
and `fd_add_seals(fd, seals)` adds some. Both return `EINVAL` for anything but a file of
`memfd_create` or of a memory mount such as `/dev/shm`. A file that has a name in a directory allows no seals: it reports `F_SEAL_SEAL` alone.

`F_SEAL_SHRINK` and `F_SEAL_GROW` block changes of the size. Both `F_SEAL_WRITE` and
`F_SEAL_FUTURE_WRITE` block writes and new writable `MAP_SHARED` mappings. Neither seal alone
prevents `ftruncate` or `posix_fallocate`. Adding `F_SEAL_WRITE` fails with `EBUSY` while a
`MAP_SHARED` mapping can be made writable, even if it is read-only now. With
`F_SEAL_FUTURE_WRITE`, existing writable mappings can keep writing until unmapped.
`F_SEAL_EXEC` keeps the execute bits as they are.

#### Shared mappings

`runtime_fs.mmap_shared` serves both read-only and writable `MAP_SHARED` requests.
The guest imports shared `env.memory` even when it has no pthread entry. A private
linear memory gets `ENOTSUP`, also for a descriptor that isn't open. Libc handles
`MAP_PRIVATE` locally. For an anonymous shared mapping it asks with `fd = -1` first.
Unless the answer is `ENOTSUP`, it creates a memfd, sizes it, maps it and closes the
descriptor. If the first answer to an `mmap` is `ENOTSUP`, libc gives a reader a
[private copy](guides/shared-memory-files.md#when-a-file-cant-be-shared) instead, and
an anonymous mapping private memory.

Lengths are positive multiples of 64 KiB after libc rounds them up. The file offset
is a nonnegative multiple of 64 KiB. Protection bits are read (`1`) and write (`2`).
Zero and other bits are invalid. As on Linux, the kernel looks at the rights of the
descriptor before the kind of file:

1. A descriptor without read access gives `EACCES`. So does one without write access
   for a writable mapping.
2. What isn't a regular file gives `ENODEV`. A file or directory in a
   [folder of the computer](guides/node-host.md#use-a-linux-directory) gives `ENOTSUP`,
   because its bytes aren't in the kernel's store.
3. A range behind the largest file that the store can hold gives `EOVERFLOW`.
4. A writable mapping of a file that is sealed against writing gives `EPERM`.

The shared buffers behind a mapping [count against the page's budget](shared-memory.md#what-is-charged).
Without room for them the call gives `ENOMEM`.

A program that imports `mmap_shared_attach` or `mmap_shared_detach`
[doesn't start](reference/compatibility.md#programs-with-a-refused-mapping-call). A prepared one starts, and only can't map a
file as shared and writable.

| `op`        | Request                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------- |
| `1` Map     | `fd`, `offset`, `length` and `prot` describe the new mapping. Both old fields are zero.             |
| `2` Remap   | `length` is the new size. `prot` keeps the current access. A failure leaves the old mapping intact. |
| `3` Protect | `length` equals `old_length`. The new `prot` applies to all aliases of the allocation.              |
| `4` Unmap   | Release one reference. Libc tracks partial unmaps until no part of the request remains.             |
| `5` Sync    | Exchange changes and flush the covered parts of the file. Libc checks the `msync` flags.            |

After Map, calls identify the request by its returned address in `old` and its
original rounded size in `old_length`. They pass `fd = -1` and `offset = 0`.
The file and permission to upgrade survive descriptor close. Unmap and Sync take
one call with `length`, `prot`, `copy`, `twin` and `capacity` all zero.

On success, `out` receives five consecutive little-endian u32 words, in order.
`bytes` covers all file parts that intersect the request. `bias` is the byte
offset of the request within that allocation. `base` is the guest copy's base
address. `shadow` is the base of its twin, the last exchanged contents, or zero
if it has none. Only `released = 1` lets libc free the old allocation and its twin.

Map, Remap and Protect first query with `copy = twin = capacity = 0`. This reserves
nothing. Libc reuses the returned addresses and allocates a 64 KiB aligned copy
if `base` is zero. A writable request also needs an aligned twin if `shadow` is
zero. Libc repeats the request with the addresses and `capacity = bytes`.
On `EAGAIN` it drops its new buffers and queries again. On success it keeps
the returned buffers, frees unused proposals and uses `base + bias` as the
address. Repeated mappings can share the same allocation.

The file holds the shared bytes. [Store notes](#store-notes-for-shared-mappings)
track changes to each guest copy. Calls, barriers and mapped atomic instructions
exchange changes with the file. Read-only copies receive changes without publishing
stores. Separate copies need synchronization to observe each other's changes.

## Threaded program imports

A program that imports `wasi.thread-spawn(i32) -> i32` and a shared `env.memory` runs as a
threaded process. Each thread is an image of that process: it maps the same shared memory and
links the same Preview 1, libc profile and `runtime_proc` imports as the main thread. A source
that imports `wasi.thread-spawn` more than once or with another signature, declares its own
memory, or exports `_start` or `wasi_thread_start(i32, i32)` with another signature fails with
`ENOEXEC`.

A program for `wasm32-wasip1-threads` that starts no thread runs with its shared `env.memory` and
without that import. Linkers drop an import that nothing calls, and keep the exported
`wasi_thread_start`. It may stay when it has the signature above.

`wasi.thread-spawn(argument)` returns a positive local ID or a negative
WASI errno. A missing executable image, a full table or a process limit
can give `-EAGAIN`. The new thread starts at `wasi_thread_start(id, argument)`,
which takes two `i32` values and has no result.

The ID returned by `wasi.thread-spawn` and passed to `wasi_thread_start` is local to
the current program image. It can equal another task's public ID. Use
`runtime_proc.thread_id()` to find the calling task in `/proc`, and
`runtime_proc.thread_id_of(local)` to find another thread of the same image.

Threads share the process's descriptors and memory. Each has a
[signal mask](#signal-mask) and a public task ID.

### Thread limits

A process can have 128 secondary threads in addition to its main thread. With
all of them alive, `pthread_create` fails with `EAGAIN` until one has ended.
This limit doesn't keep the process from calling `fork`.

All processes and threads of a page share a table of 320 rows. Programs can't
take the last 8, which are for commands that the page starts. When no other row
is free, `pthread_create`, `fork` and `posix_spawn` fail with `EAGAIN`. A thread
gives its row back after it has ended. A child that has ended keeps its row until
its parent waits for it, as on Linux. The per-user limit below also applies.

### When a thread ends

Libc calls `thread_exit` before waking a joiner. This releases the thread's
place under the process limit. A Worker can run another thread later.

### Resource limits

`runtime_proc.prlimit(pid, resource, new_ptr, old_ptr)` reads or sets a limit.
Use PID 0 for the caller and Linux resource numbers 0–15. Other numbers
return `-EINVAL`. A zero `new_ptr` only queries. A zero `old_ptr` skips
the output. `RLIM_INFINITY` is all 64 bits set. Each nonzero pointer names two little-endian `u64`
values, soft and hard. The old values are returned at `old_ptr`. A soft
limit above the hard limit gives `EINVAL`. An unprivileged process cannot
raise a hard limit or change limits for a different user or group (`EPERM`).

- `RLIMIT_NOFILE` (7) starts at 1,024. A new descriptor must fit below
  the soft limit. Lowering it leaves already open descriptors alone.
- `RLIMIT_NPROC` (6) starts at the process table capacity. It counts the
  user's processes, including unreaped children, and their other threads.
  Root is exempt.
- Other resources start at `RLIM_INFINITY`. The kernel remembers their
  limits without enforcing them.

Threads share the limits. A child inherits them and `exec` preserves them.

## Canonical path query

`runtime_fs.path_realpath` is unavailable.

## Path probe

`runtime_fs.path_probe` is unavailable. Use individual path queries.

## Guest filesystem watches

Use [inotify](#watching-files-with-inotify) from a program and
[`runtime.filesystem.watch()`](vfs.md#watches) from the page.

## Watching files with `inotify`

Three calls of `runtime_fs` make and change a descriptor that tells what happens to files, as `inotify(7)` describes it. Each
answers a number from 0 on, or `-errno`.

- `runtime_fs.inotify_init1(flags: i32) -> i32`: creates the descriptor. The flags are `1` (`IN_CLOEXEC`) and `2`
  (`IN_NONBLOCK`), and any other one fails with `-EINVAL`. `-EMFILE` when the process has no descriptor left, or when 256 of
  these are open in the whole system.
- `runtime_fs.inotify_add_watch(fd: i32, path_ptr: u32, path_len: u32, mask: i32) -> i32`: watches the file that the path leads
  to from the current directory, or gives the watch that `fd` has on it the new mask. Answers the number of the watch. The bits
  are those of Linux. A mask may name no event at all, such as `IN_ONLYDIR` alone. `0` and unknown bits fail with `-EINVAL`, also
  when `fd` is not open. `0x08000000` is an addition (`IN_RECURSIVE`): the watch is for all that is below the directory too, and
  its events have the path from there in place of a name. Further errors are `-EBADF`, `-EINVAL` for a descriptor of another kind
  and for `IN_MASK_ADD` with `IN_MASK_CREATE`, `-EEXIST` for `IN_MASK_CREATE` when there is a watch, `-ENOTDIR` for `IN_ONLYDIR`
  when it is no directory, `-EACCES` without permission to read the file, `-ENOSPC` when there is no room for another watch, and
  those of a path.
- `runtime_fs.inotify_rm_watch(fd: i32, number: i32) -> i32`: ends a watch, which is told as `IN_IGNORED`. `-EINVAL` when `fd`
  has no such watch.

`fd_read` gives whole records of `struct inotify_event`: the number of the watch, the event, the number that joins both halves
of a move and the length of the name, four bytes each, and then the name with zeros up to a multiple of 16. It fails with
`EINVAL` when the first record does not fit, so also for one empty buffer. Without a record it waits, or fails with `EAGAIN`.
One call may bring only 8 KiB of records, also into a larger buffer. The next one brings the rest.
An event that is the same as the newest unread one is told once. A reader with 512 KiB of unread records loses what comes
after them, and gets `IN_Q_OVERFLOW` for the watch `-1` at the end. The records share their
memory with the pipes of all programs, and a reader for whose next one there is no room loses it in the same way. So do those who are told last of a change that thousands of watches hear of, and an `IN_ONESHOT` watch that loses it stays
for the next one.

Whoever watches a named pipe hears of it when somebody opens or closes it, but not when somebody reads or writes there, unlike on
Linux.

A file that has lost its last name and is still open goes on telling the directory where it was, under that name, unless the
watch has `IN_EXCL_UNLINK`. The kernel knows the last 237 such names, and only those of files that were removed while somebody
watched. A watch that begins later hears nothing of them, unlike on Linux.

## Positioned reads and writes

`fd_pread` and `fd_pwrite` read and write at an offset without moving the descriptor's own. Both calls use the given offset and leave the shared position alone.

- A closed descriptor gives `EBADF`. A negative offset gives `EINVAL`.
- A directory gives `EISDIR`. A pipe cannot seek.
- Offsets above 2^53−1 (`Number.MAX_SAFE_INTEGER`), the largest file offset the runtime holds,
  are past the end of any file. A read there returns 0 bytes, as Linux's read past `s_maxbytes`
  does. A write returns `EFBIG` (`22`), as `fd_filestat_set_size` does for a size
  past the same bound.

At any supported offset, `fd_pread` on `/dev/null` returns zero bytes and
leaves the destination untouched. `fd_pwrite` discards the bytes and reports the total
length of the vectors, including zero for an empty write. Both calls check the same guest
memory ranges as `fd_read` and `fd_write`. The position stays zero across duplicates and
sibling threads.

## Advisory file locks

`runtime_fs` exposes inode-keyed advisory file locks matching Linux (`fs/locks.c`) and gVisor
(`pkg/sentry/fs/lock`), separating BSD open-file-description locks (`flock`) from POSIX byte-range
locks (`fcntl`), and additionally supporting Linux OFD byte-range locks (`F_OFD_*`). Both imports
return **positive WASI errno** (`0` on success).

```text
runtime_fs.fd_flock(fd: u32, operation: u32) -> errno
runtime_fs.fd_lock(
  fd: u32,
  cmd: u32,
  type: u32,
  whence: u32,
  start: i64,
  len: i64,
  out_ptr: u32,
) -> errno
```

### Whole-file locks (`fd_flock`)

`operation` uses the standard `sys/file.h` bits: `LOCK_SH` (`1`), `LOCK_EX` (`2`), `LOCK_UN` (`8`),
optionally OR'd with `LOCK_NB` (`4`). Exactly one base operation must be selected; unknown bits or
multiple base operations return `EINVAL` (`28`).

Locks are scoped to the **open file description (OFD)**:

- `dup` and descriptors inherited across `spawn`/`exec` share one OFD identity and therefore share
  the lock.
- Re-locking through the same OFD updates the mode: `LOCK_EX -> LOCK_SH` downgrades and wakes
  waiting shared lock requests; converting between `LOCK_SH` and `LOCK_EX` drops the prior lock
  before checking contention (matching Linux `flock(2)` even when `LOCK_NB` is set, so a failed
  nonblocking `LOCK_SH -> LOCK_EX` conversion returns `EAGAIN` without leaving `LOCK_SH` held and
  two blocking upgraders do not deadlock).
- No read or write right is required on `fd`, and every kind of open file can be locked, as on Linux:
  files and directories, but also pipes, sockets, terminals and `/dev/null`. The two ends of a pipe
  are one file, so a lock on one end conflicts with a lock on the other. A descriptor opened with
  `O_PATH` returns `EBADF`.
- Closing the last descriptor referencing an OFD, or exit/revocation of all sessions holding that
  OFD, releases the lock automatically and wakes queued waiters.
- The runtime has 512 lock records for both lock families. Setting a
  lock needs two free records to allow for splits. Unlocking the middle
  of a range can need one. Insufficient room gives `ENOLCK` (46).
  A blocking lock wait returns `EINTR` after a handler without `SA_RESTART`.

### Byte-range locks (`fd_lock`)

`cmd` selects the operation: `0` = `F_GETLK`, `1` = `F_SETLK`, `2` = `F_SETLKW` (process-scoped
POSIX record locks), and `3` = `F_OFD_GETLK`, `4` = `F_OFD_SETLK`, `5` = `F_OFD_SETLKW`
(open-file-description-scoped byte-range locks). `type` is `0` = `F_RDLCK`, `1` = `F_WRLCK`, or
`2` = `F_UNLCK`. `whence` is `0` = `SEEK_SET`, `1` = `SEEK_CUR`, or `2` = `SEEK_END`. `len == 0`
locks through EOF (infinity); negative `len` locks `[pos + len, pos)`. Resulting negative offsets
return `EINVAL` (`28`); offsets above `Number.MAX_SAFE_INTEGER` return `EOVERFLOW` (`61`).

- Checks run in Linux `fcntl(2)`'s order. A descriptor that is not open returns `EBADF` (`8`)
  before anything else. Then an unknown `cmd`, `whence` or `type` returns `EINVAL`, and so does an
  invalid range, or `EOVERFLOW` for one past the largest offset. The range is checked before an
  `F_SETLK` type and the `F_GETLK` type is checked first, as Linux does. Then `F_GETLK` validates
  `out_ptr` (`EFAULT`, `21`); the other commands never read it. Only then is the descriptor's
  access mode checked, so an `F_UNLCK` on any open file succeeds.
- `F_SETLK` / `F_SETLKW` (and their `F_OFD_*` variants) require read access for `F_RDLCK` and
  write access for `F_WRLCK` (`EBADF`, `8`, otherwise).
- A lock owner never conflicts with itself: overlapping edits split, replace and coalesce ranges.
- All threads of a process share its POSIX record locks. Locks survive a successful `exec` for descriptors
  inherited into the replacement image (while descriptors closed on `exec` release the process's
  POSIX locks on their inodes).
- `F_GETLK` / `F_OFD_GETLK` require `type` to be `F_RDLCK` or `F_WRLCK` (`F_UNLCK` returns
  `EINVAL`, `28`), validate the 24-byte little-endian output span at `out_ptr` (`EFAULT`, `21`, if
  invalid), and write `{ u32 type, i32 pid, i64 start, i64 len }` (`type = F_UNLCK` when no
  conflict exists, with only the type word written in that case. `pid = -1` for conflicting OFD locks, and `pid = 0` for a POSIX lock held by
  a handle that runs for no process, such as a public file handle).
- A blocking lock request lets other processes run. A cycle of blocking
  POSIX lock requests can give `EDEADLK`. A signal handler without
  `SA_RESTART` can end the wait with `EINTR`.
- Per POSIX, closing **any** file descriptor referring to an inode releases all process-scoped
  POSIX record locks held by that process on that inode while leaving `flock` and `F_OFD_*` locks
  on other open file descriptions intact. Process exit releases the
  process locks. Locks follow the inode across `rename` and `unlink`.

## Named semaphores

The named semaphore imports in the [index](#import-index) are unavailable.
A libc declaration alone does not enable them.

## Kernel POSIX sockets (`runtime_net`)

The kernel manages sockets and readiness in the shared tables. These imports
return zero on success or a positive WASI errno.

- `runtime_net.socket(domain: u32, type: u32, protocol: u32, out_fd_ptr: u32) -> u32`
- `runtime_net.socketpair(domain: u32, type: u32, protocol: u32, out_fds_ptr: u32) -> u32`
- `runtime_net.bind(fd: u32, addr_ptr: u32, addr_len: u32) -> u32`
- `runtime_net.listen(fd: u32, backlog: i32) -> u32`
- `runtime_net.connect(fd: u32, addr_ptr: u32, addr_len: u32) -> u32`
- `runtime_net.accept4(fd: u32, addr_ptr: u32, addr_len_ptr: u32, flags: u32, out_fd_ptr: u32) -> u32`
- `runtime_net.getsockname(fd: u32, addr_ptr: u32, addr_len_ptr: u32) -> u32`
- `runtime_net.getpeername(fd: u32, addr_ptr: u32, addr_len_ptr: u32) -> u32`
- `runtime_net.getsockopt(fd: u32, level: i32, optname: i32, val_ptr: u32, len_ptr: u32) -> u32`
- `runtime_net.setsockopt(fd: u32, level: i32, optname: i32, val_ptr: u32, val_len: u32) -> u32`
- `runtime_net.send(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, out_len_ptr: u32) -> u32`
- `runtime_net.recv(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, out_len_ptr: u32) -> u32`
- `runtime_net.sendto(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, addr_ptr: u32, addr_len: u32, out_len_ptr: u32) -> u32`
- `runtime_net.recvfrom(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, addr_ptr: u32, addr_len_ptr: u32, out_len_ptr: u32, out_flags_ptr: u32) -> u32`
- `runtime_net.sendmsg(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, addr_ptr: u32, addr_len: u32, fds_ptr: u32, fds_count: u32, out_len_ptr: u32) -> u32`
- `runtime_net.recvmsg(fd: u32, buf_ptr: u32, buf_len: u32, flags: u32, addr_ptr: u32, addr_len_ptr: u32, fds_ptr: u32, fds_cap: u32, out_len_ptr: u32, out_flags_ptr: u32, out_fds_count_ptr: u32) -> u32`
- `runtime_net.shutdown(fd: u32, how: u32) -> u32`

Wire constants: `domain` is `1` (`INET4`), `2` (`INET6`), or `3` (`UNIX`); `type` base (`& 0xff`)
is `1` (`STREAM`) or `2` (`DGRAM`) with optional `SOCK_CLOEXEC` (`0x2000`) and `SOCK_NONBLOCK`
(`0x4000`); `protocol` is `0` (default), `6` (`TCP`, stream only) or `17` (`UDP`, datagram only);
`shutdown` `how` is 1 (read), 2 (write) or 3 (both).

`socket` writes one u32 descriptor and `socketpair` writes two.
For `accept4`, pass a **nonzero** `out_fd_ptr` to receive the u32
descriptor. At address zero the call still accepts the connection
but skips the descriptor write. Set `SOCK_CLOEXEC` and `SOCK_NONBLOCK`
in `accept4` independently of the listener's flags. A TCP connection has the
options of its listener, and a Unix one starts without them.

The runtime has 1,024 socket slots. A pair needs two.
Socket table exhaustion gives `ENFILE`. `socketpair` takes only Unix streams and ignores
the protocol argument. `socket` rejects an unknown domain with `EAFNOSUPPORT`,
an unsupported type with `ENOTSUP` and a protocol mismatch with
`EPROTONOSUPPORT`. Unix datagram sockets are unsupported.

Sends accept `MSG_DONTWAIT` (`0x40`) and `MSG_NOSIGNAL` (`0x4000`).
Receives also accept `MSG_PEEK` (1), `MSG_WAITALL` (2), `MSG_TRUNC`
(`0x20`) and `MSG_CMSG_CLOEXEC` (`0x40000000`). Unknown bits give
`ENOTSUP`. `MSG_PEEK | MSG_WAITALL` doesn't wait for the whole length: it
returns what is there, as POSIX allows, where Linux waits on a TCP socket.
Lengths and flag outputs are u32 words. Advance by the actual
count on short stream transfers. Blocking calls can return `EINTR` before
progress. Untimed socket waits can restart with `SA_RESTART`. With a
socket timeout a handler can interrupt the wait even with `SA_RESTART`.
Expiry can give `EAGAIN`. A partial transfer returns its count.

`bind` takes a wire address. Use port 0 to allocate a port and
`getsockname` to learn it. A nonnegative `listen` backlog allows
`min(backlog, 1024) + 1` pending connections, subject to available
sockets. With an empty queue, `accept4` waits while the listener accepts
connections, or gives `EAGAIN` in nonblocking mode. A Unix listener
keeps queued connections after `SHUT_RD` or `SHUT_RDWR`. Once the queue
is empty, blocking `accept4` gives `EINVAL` immediately and nonblocking
`accept4` gives `EAGAIN`. See [listener readiness](#poll-state).

A second nonblocking `connect` while the first is pending gives
`EALREADY`. Check `SO_ERROR` after a readiness notification.

On connected TCP and Unix streams, `sendto` and `sendmsg` ignore the
destination and send to the connected peer. Stream `recvfrom` and
`recvmsg` report a source address length of zero.

`fstat` on a new or accepted socket starts with mode `0777` and zero access,
modification and change times. Duplicates and inherited descriptors share
changes made with `fchmod` and `futimens`. A Unix socket path starts with the
socket's mode filtered by the process umask. Later changes to the path and
the socket are independent.

`fds_ptr` points to u32 descriptors. On a Unix stream `sendmsg` sends the
`fds_count` open files with the first byte of the message. More than 253 give
`EINVAL`, a number without an open file gives `EBADF` and sends nothing, and
`ENOBUFS` means that more than 1,024 files are on their way already. Other
sockets, and a message without bytes, ignore them. `recvmsg` writes at most `fds_cap` new
descriptors. With `MSG_CMSG_CLOEXEC` (`0x40000000`) each one closes on `exec`.
See [Unix streams](unix-sockets.md#open-files-in-messages).

For these outputs, a zero pointer omits just that write. Each nonzero
pointer must address a writable u32. A successful call still transfers
data when an output is omitted.

| Output | Calls | Value |
| --- | --- | --- |
| `out_len_ptr` | `send`, `sendto`, `sendmsg`, `recv`, `recvfrom`, `recvmsg` | Byte count, subject to `MSG_TRUNC` below |
| `out_flags_ptr` | `recvfrom`, `recvmsg` | `MSG_TRUNC` for a truncated datagram, `MSG_CTRUNC` (8) when files found no room, otherwise 0 |
| `out_fds_count_ptr` | `recvmsg` | How many descriptors came |

Datagram sockets (`DGRAM`) move one whole datagram per call:

- `sendto` and `sendmsg` use the wire address at `addr_ptr`, or the connected
  peer when `addr_len` is zero. `send` uses the connected peer. Without a
  peer or a destination the call gives `EDESTADDRREQ`.
- A datagram larger than 65,507 bytes for IPv4 or 65,527 for IPv6 gives
  `EMSGSIZE`. The kernel can copy part of the input before checking
  the limit. It transmits none of the oversized datagram. A zero-length
  datagram is a record.
- `recvfrom` and `recvmsg` take the oldest record. The byte count is the
  number copied, or the record's full length if the input flags include
  `MSG_TRUNC`. A short buffer sets the output `MSG_TRUNC` bit (`0x20`)
  regardless of the input flags. `MSG_PEEK` leaves the record queued.
  The kernel checks the output spans before taking the record.
  Receive staging uses at most 65,527 bytes.
- `recv` takes one record too and honors input `MSG_TRUNC` the same way. A zero-capacity receive
  waits for a record and takes it.
- The first `sendto` or `connect` of an unbound socket binds the wildcard to an ephemeral port.
  TCP and UDP have separate port spaces.
- A connected UDP socket uses its peer as the default destination and
  filters incoming datagrams by peer. Use `AF_UNSPEC` (domain byte 0) to disconnect.
- Non-loopback destinations are unavailable. A send to an external
  address fails with `ENETUNREACH`. A datagram that cannot fit in the
  receiver's queue can be dropped without notifying the sender.
- `listen` and `accept4` return `EOPNOTSUPP`; `shutdown` of an unconnected socket returns `ENOTCONN`.
- Use `runtime_net.recv` and `runtime_net.send` for datagrams. Preview 1
  `sock_recv` and `sock_send` return `ENOSYS`.

Addresses use an ABI-neutral wire format: `INET4` is 7 bytes (`[1, port_be: u16, ipv4: 4B]`),
`INET6` is 23 bytes (`[2, port_be: u16, ipv6: 16B, scope_id_le: u32]`), and `UNIX` is `1 + N`
bytes (`0 <= N <= 108`, `[3, sun_path: N bytes]`, where `N = 0` is unnamed, a leading NUL byte
selects the abstract namespace, and other non-empty names resolve as POSIX pathnames under the
calling process's kernel root and `cwd`). Supply a u32 capacity through `addr_len_ptr`.
The kernel copies as much as fits and writes the full wire length.
`getsockname` and `getpeername` require the length pointer and a buffer
for nonzero capacity. Two null pointers give `EFAULT` even on a connected
socket. For an optional peer address, as in `accept4`, `recvfrom`
and `recvmsg`, two null pointers skip the output.

#### Socket options

At level `SOL_SOCKET` (1) ordinary values are little-endian 32-bit words.
`getsockopt` takes a u32 capacity by pointer and writes the number of
bytes copied. `setsockopt` takes a byte count by value.

| Option number | Behavior |
| --- | --- |
| `SO_TYPE` 3, `SO_ACCEPTCONN` 30, `SO_PROTOCOL` 38, `SO_DOMAIN` 39 | Read only. |
| `SO_ERROR` 4 | Reading clears the pending error. |
| `SO_PEERCRED` 17 | Read only on all socket types. Three 32-bit words: the PID, user and group of the peer. A client gets those of the program that called `listen`. A socket that isn't a connected or listening Unix socket has PID 0, user -1 and group -1. |
| `SO_REUSEADDR` 2, `SO_BROADCAST` 6, `SO_KEEPALIVE` 9 | Set zero or nonzero. Reading returns 0 or 1. Setting the broadcast bit does not grant network access. Two datagram sockets that both set `SO_REUSEADDR` can have the same port. A datagram then comes to the one that is connected to its sender, or else to one that isn't connected. |
| `SO_SNDBUF` 7, `SO_RCVBUF` 8 | Setters succeed without changing the reported 65,536 bytes. |
| `SO_LINGER` 13 | Two words, enabled and seconds. Enabled with zero seconds requests reset on close. |
| `SO_RCVTIMEO` 20, `SO_SNDTIMEO` 21 | Two i64 values, seconds and microseconds. Supply exactly 16 bytes. Zero disables the timeout. Microseconds outside 0 to 999,999 give `EDOM`. With seconds below zero, the calls that the option limits never wait, as with `O_NONBLOCK`, and it reads back as zero. |

`TCP_NODELAY` (level 6, option 1) applies to TCP. Set `IPV6_V6ONLY`
(level 41, option 26) before binding an IPv6 port. Unix streams
accept only `SOL_SOCKET`. Any other level gives `ENOTSUP` on a Unix
stream, even an unknown level. An unknown `SOL_SOCKET` option gives
`ENOPROTOOPT`, as do unknown options or levels on IP sockets.

An empty send on a healthy stream returns zero. A TCP socket that
has never connected reports `EPIPE`, as does a stream after `SHUT_WR`. After a TCP reset, the
first write reports any pending `ECONNRESET` without a signal. Once that error is consumed,
even an empty write fails with `EPIPE`. An empty pipe write returns 0 even when the last reader
has closed.

When the page has no memory for a loopback stream's bytes, a write returns the bytes accepted so
far, or fails with `ENOBUFS` if none were. A blocking write returns too instead of waiting. The
connection stays usable.

On `EPIPE`, kernel socket writes and non-empty pipe writes raise `SIGPIPE` on the writing thread,
subject to the signal mask and disposition. A pipe write whose last reader left after part of its
bytes went in returns their count and raises `SIGPIPE` too, as Linux's `pipe_write` does. `MSG_NOSIGNAL` suppresses the signal on socket sends.

Preview 1 uses `fd_write` for both `write` and `writev`. When all vectors are empty, Waffle
libc checks the descriptor with `fd_fdstat_get` and returns zero for a writable descriptor
without calling `fd_write`. This preserves the different Linux results for the two calls.

### Outbound egress

Pass `networkEgress` to `runtime.spawn` or `runtime.run` to give that command
and its descendants access to outside services. Every program in a system
shares the `networkEgress` passed to `runtime.boot()`, so check each
destination in `connect`. The page supplies `connect`
for TCP and `resolve` for DNS. A connection can carry names learned by
the resolver for its numeric destination. External UDP is unavailable.
See [outbound connectors](network.md#outbound-connectors).

### Name resolution

The C library reads [the files in `/etc`](vfs.md#files-in-etc).
The default resolver address is `127.0.0.1:53`. When a command has a
resolver, Waffle serves DNS on loopback and sends questions to the page.
A [page lookup](network-lookup.md) uses its own options.

- **Queries.** It serves queries with `QR` clear, opcode `QUERY`, one question and class `IN`.
  Another opcode, another class or an `OPT` question gets `NOTIMP`; an unreadable question, two
  `OPT` records or a UDP query over its reply limit gets `FORMERR`. A message shorter than a
  header, or one with `QR` set, gets no reply.
- **Authority.** A query goes to the `resolve` of the egress record its sender held at that
  `sendto` (UDP) or at its `connect` (TCP), never one chosen by source port or by whoever started
  the forwarder. With no `resolve`, as for a process without one or a page without a resolver,
  the reply is `SERVFAIL`; musl then retries and `getaddrinfo` returns `EAI_AGAIN` once its
  timeout passes.
- **Exchanges.** `resolve` receives the query under a transaction ID the forwarder picks. Only
  a response with that ID and the same question (name compared ignoring ASCII case, type and
  class) is answered; any other response is ignored. Each query is its own exchange, so
  identical queries in flight are not merged and a late response to an earlier, finished one
  goes nowhere. No usable response within 2 s, or a rejected `resolve`, gets `SERVFAIL`. The
  exchange's signal aborts at that deadline, at the last close of the asking UDP socket or the
  client's full close of the asking TCP connection, and at runtime disposal. A full close also
  drops the connection's unsent replies; after a write half-close (`shutdown(SHUT_WR)`) the
  connection still gets its answers, then closes.
- **Replies.** A reply carries the query's own ID and comes from `127.0.0.1:53`
  (`::ffff:127.0.0.1` for a dual-stack IPv6 socket). Over UDP a reply may be 512 bytes, or with
  `OPT` the advertised payload size clamped to 512–4,096; a larger response is sent as its header
  with `TC` set, its question and, if the query had one, an `OPT` record, so the client retries
  over TCP. Over TCP each message has a two-byte length; a query may be 4,096 bytes (a longer
  frame closes the connection) and a reply 65,535.
- **Hints.** When `resolve` returns a complete `NOERROR` answer to an `A` or `AAAA` question,
  the question's record learns each address of that type and class `IN` at the end of the
  answer's CNAME chain, under the question name, as described in
  [Outbound egress](#outbound-egress). The chain must start at the question name, give each name
  on it at most one `IN` CNAME to a name not yet on it, and hold at most eight hops; any other
  shape, an unreadable record or a question name that is not a hostname adds nothing. Ignored,
  late and failed exchanges add nothing. A hint stays for the shortest TTL on that chain and for
  at least 120 seconds, also when the TTL is 0. An address keeps two names, and a record 4,096
  addresses, so newer ones can push a hint out earlier.
- **Truncation.** An answer `resolve` returns with `TC` already set may hold partial record sets
  (RFC 2181 §9), so it neither adds nor removes a hint. The forwarder's own truncation of a UDP
  reply over the guest's limit does not affect learning: the hints come from the complete answer
  `resolve` returned. The guest's retry over TCP is a new exchange.
- The server allows 64 concurrent exchanges and 16 TCP connections.
  It answers questions on each TCP connection in order. The idle timeout is 10 seconds.

## Fork (Phase 1)

The `fork_begin`, `fork_restore` and `fork_exit` imports are unavailable.
Use [continuation fork](#continuation-fork) or `posix_spawn`.
