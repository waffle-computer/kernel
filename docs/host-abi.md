# Waffle host ABI

Waffle exposes browser-side capabilities to WebAssembly guests without requiring a second runtime owner. The page creates one `createRuntime()` instance, and workers receive borrowed filesystem and process capabilities through explicit bootstrap messages.

## Contents

- [Ownership](#ownership), [import index](#import-index) and [compatibility](#compatibility)
- [Admission](#process-admission), [prepared programs](#prepared-programs), [exec](#process-image-replacement) and [continuation fork](#continuation-fork)
- [Process identity](#process-identity-import), [groups](#process-groups-and-sessions), [jobs and signals](#jobs-and-signals) and [collection](#process-collection-and-reuse)
- [Descriptor flags](#descriptor-flags-and-duplication), [inheritance](#inherited-descriptor-list), [reopening](#reopen-an-existing-descriptor) and [terminals](#guest-pseudoterminals-tty)
- [Paths](#byte-pathnames), [permissions](#inode-permission-query), [libc](#libc-profile-imports), [watches](#guest-filesystem-watches) and [locks](#advisory-file-locks)
- [Memory groups](#memory-group-imports), [threads](#threaded-program-imports) and [notification waits](#mixed-notification-waits)
- [Network and preview](#network-and-preview), [POSIX sockets](#kernel-posix-sockets-runtime_net), [WebGPU](#webgpu-presentation) and [audio and media](#audio-and-media)

## Ownership

`SharedFilesystem` owns the VFS kernel worker, its storage, the identity allocator and the filesystem's lifetime. A process receives a VFS identity, which carries its own shared-memory lane, and descriptor bindings; it never receives the page's filesystem owner or its disposal method. `Runtime.dispose()` fences admitted filesystem work, stops consumers only after quiescence, closes owned services last, and releases the duplicate-bundle ownership guard.

## Import index

`bun run check:owners` compares the `runtime_proc`, `runtime_fs`, `runtime_shm`
and `runtime_net` lists with the imports that the kernel answers. The graphics, audio and media imports below
are documented separately from those four checked sets.

- `runtime_proc`: `getpid`, `process_id`, `thread_id`, `thread_id_of`, `thread_kill`, `thread_exit`, `parent_process_id`, `spawn`, `exec`, `fork_reserve`, `fork_resume`, `pipe2`, `tty_openpt`, `tty_open_peer`, `tty_ioctl`, `dup`, `fd_dup`, `fd_cloexec`, `waitid`, `kill`, `kill_group`, `setpgid`, `setsid`, `getpgid`, `getsid`, `probe_process`, `start_status`, `release_start_status`, `signal`, `signal_mask`, `signal_pending`, `claim_signal`, `sigsuspend`, `sigtimedwait`, `prlimit`, `itimer_get`, `itimer_set`, `clock_nanosleep`, `reboot`, `eventfd`, `timerfd_create`, `timerfd_settime`, `timerfd_gettime`, `signalfd`, `pidfd_open`, `epoll_create1`, `epoll_ctl`, `epoll_pwait`, `ppoll`, `__waffle_fatal`, `__waffle_wait32`, `__waffle_wait64`, `exec_access`, `job_of`, `pipe`, `wait_job`, `kill_job`, `poll`, `interrupted`, `inherited_fd`
- `runtime_fs`: `path_filestat_set_mode`, `fd_filestat_set_mode`, `path_filestat_ext`, `fd_filestat_ext`, `path_access`, `path_open_mode`, `path_create_directory_mode`, `path_mkfifo`, `path_truncate`, `nprocessors`, `uname_release`, `path_statfs`, `fd_statfs`, `sysinfo`, `umask`, `chdir`, `fchdir`, `getcwd`, `cwd_route`, `fd_get_seals`, `fd_add_seals`, `sync`, `fd_flock`, `fd_lock`, `inotify_add_watch`, `inotify_init1`, `inotify_rm_watch`
- `runtime_shm`: none yet
- `runtime_net`: `socket`, `socketpair`, `bind`, `listen`, `connect`, `accept4`, `getsockname`, `getpeername`, `getsockopt`, `setsockopt`, `send`, `recv`, `sendto`, `recvfrom`, `sendmsg`, `recvmsg`, `shutdown`

The last eight of `runtime_proc`, from `exec_access` on, are there only for the `env` and `xargs` of the
published program release. `poll` takes one subscription, for a job or for the start of a child, and
answers anything else with `-ENOSYS`. New programs use `posix_spawn` and `waitid`.

Both cores return `-ENOSYS` for the following `runtime_proc` imports and `ENOSYS` for the
`runtime_fs` and `runtime_shm` imports below. The one exception is
[`runtime_proc.children_cpu_time`](#cpu-time), which the Rust core implements.
The sections below describe what each call should do.

- Not built yet in `runtime_proc`: `spawn_error`, `fork_begin`, `fork_restore`, `fork_exit`, `sleep_read`, `sleep_ppoll`, `sleep_reserve`, `sleep_resume`, `fill_stdio`, `fd_kind`, `fd_reopen`, `read`, `write`, `children_cpu_time`, `sigqueue`, `default_signal`, `timer_create`, `timer_settime`, `timer_gettime`, `timer_getoverrun`, `timer_delete`
- Not built yet in `runtime_fs`: `path_open_cooperative`, `fd_reopen_alias`, `path_permissions_get`, `memfd_create`, `mmap_shared_attach`, `mmap_shared_detach`, `sem_attach`, `sem_detach`, `sem_wait`, `sem_post`, `sem_getvalue`, `path_realpath`, `path_probe`, `watch_open`, `watch_ready`, `watch_read`, `watch_next`, `watch_close`
- Not built yet in `runtime_shm`: `group_grow`, `shm_create`, `shm_attach`, `shm_detach`, `shm_pin`, `shm_route`, `shm_route_group`, `shm_accept`, `shm_unpin`, `shm_publish`, `shm_publication_open`, `shm_withdraw`, `futex_wait32`, `futex_wait64`, `futex_wake`, `futex_watch`, `futex_unwatch`, `parallelism`

`__waffle_wait32` and `__waffle_wait64` stand in a prepared program for the instructions
`memory.atomic.wait32` and `memory.atomic.wait64`.

- `runtime_audio`: `open`, `write`, `read`, `wait`, `status`, `control`, `close`
- `runtime_media`: `open`, `append`, `completions`, `arena_write`, `arena_read`, `close`
- `runtime_gpu`: `open`, `append`, `completions`, `payload`, `close`

Every guest address, length and count these imports and `wasi_snapshot_preview1` take is an unsigned 32-bit value. A shared memory can grow past 2 GiB, where an `i32` argument reaches JavaScript as a negative number, so each handler reads it with `>>> 0` before use. An iovec array that does not fit in memory is `EFAULT`.

## Audio and media

Pass a session from `(await runtime.audio()).createAudioSession({ playback: true })` as
`audio` to `runtime.spawn` or `startCommand`. Capture requires `capture: true` and browser
permission. For codecs, pass a session from `(await runtime.media()).createMediaSession()`
as `media`. The command's descendants inherit the selections. Each image that imports a
selected service gets a fresh grant, including after `exec`. Stopping the command revokes
its grants. Disposing a session revokes its grants across commands.

The default Preview 1 launcher accepts the imports below even without a session.
An ungranted `open` returns `-ENODEV`. An image with a grant cannot fork (`-ENOSYS`).
Imports alone do not prevent a fork. The stock WASI host cannot supply these imports.

All arguments and results are `i32` except `timeout_ns`, a signed `i64`. A negative
timeout waits indefinitely. Errors are negative WASI errno values. Blocking operations
release their locks before dispatching signals. An interrupted wait returns `-EINTR`
if the handler returns.

### Audio streams

`runtime_audio.open(desc, out)` reads five little-endian 32-bit words from `desc` in
order. They specify direction (0 playback, 1 capture), channels, sample rate, ring capacity
in frames and flags (bit 0 requires the exact rate). On success, `out` receives six words
giving the stream ID, actual sample rate, channels, render quantum, prefill and capacity.
The last three values count frames.

A runtime has at most 16 open playback streams and 4 open capture streams across all its
processes. Starting a program uses none of them. `open` returns `-EMFILE` at that limit, or when
the image already uses every stream its session grants it. A closed stream counts until the
mixer has released it. The buffers for an image's streams are allocated when it starts, so an
image whose buffers do not fit in shared memory fails to start with `ENOMEM`.

A signal cancels a pending `open`, which returns `-EINTR`. The same thread can retry at once: its
next `open` in that direction first waits until the mixer has released the cancelled stream, and a
signal interrupts that wait too. `open` does not wait for a stream that another thread cancelled,
or for one that was closed.

| Import                                    | Operation                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `write(id, pcm, frames)`                  | Queue interleaved float32 playback and return the frame count written.                                                                           |
| `read(id, pcm, frames)`                   | Copy captured float32 samples and return the frame count read.                                                                                   |
| `wait(id, min_frames, timeout_ns, flags)` | Wait for playback space or captured frames. Bit 0 waits through suspension. Bit 1 waits for drain.                                               |
| `status(id, out)`                         | Write six words for context state, available frames, free frames, xruns, latency in microseconds and flags, then a 64-bit processed frame count. |
| `control(id, op, 0)`                      | Request drain (1) or drop buffered frames (2).                                                                                                   |
| `close(id)`                               | Release the stream.                                                                                                                              |

Playback goes to two speakers. A stream with 1, 2, 4 or 6 channels is mixed as Web Audio does for
[speakers](https://webaudio.github.io/web-audio-api/#ChannelLayouts): mono plays on both sides, and
the center of a 5.1 stream (left, right, center, low frequencies, surround left, surround right) is
in both. Any other stream plays its first two channels only. A mono microphone fills both channels of a stereo
recording, and a stereo microphone is averaged into a mono one. Other recordings get silence in the
channels that the microphone doesn't have.

When the microphone is unplugged or its permission is withdrawn, `read` and `wait` on its streams return
`-ENODEV`. Close such a stream and open another one to record from the microphone the browser offers
then.

### Media connections

`runtime_media.open(0, out)` writes the image's connection ID to `out`. Threads share
one command queue and one completion queue. A concurrent second reader gets `-EBUSY`.

`open` returns `-EMFILE` while another thread is opening the connection and once it is open. A
signal cancels a pending `open`, which returns `-EINTR`. The same thread can retry at once: its
next `open` first waits for the cancellation to finish, and a signal interrupts that wait too.

| Import                                           | Operation                                                                                                       |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `append(id, cmd, len)`                           | Submit a framed codec command.                                                                                  |
| `completions(id, dst, len, timeout_ns, written)` | Copy replies to guest memory and write the byte count to `written`.                                             |
| `arena_write(id, handle, src, len)`              | Copy bytes to the upload arena and write four 32-bit words to `handle` for slot, generation, offset and length. |
| `arena_read(id, handle, dst, len)`               | Claim and copy a download range using a handle from a reply.                                                    |
| `close(id)`                                      | Close the shared connection.                                                                                    |

A decoder refuses a chunk with `-EAGAIN` while the program holds 8 of its outputs (4 where shared
memory has a budget, as on iPhone) or while that many chunks wait in the browser's queue. An output
is held until it is released and its ranges are read. The limit applies to input only: every chunk that was
accepted still delivers its outputs, so more than 8 can be held for a while, most of all during a
flush. After `-EAGAIN`, release outputs or wait for replies, then send the same chunk again. When
there is room for it, the reply `CODEC_READY` (5118) with the codec's ID comes, also if the decoder
gave no output. Encoders do the same for `SUBMIT_FRAME`. All codecs, also decoders, refuse input while
the 30 MiB below are full.

A refused chunk is sent again as it is. A refused frame has lost its place, so its bytes have to be
sent again too:

- After a refused `SUBMIT_FRAME`, write the frame with `arena_write` again and submit the new range.
- When the last `UPLOAD_FRAME_STRIP` is refused, the whole upload is dropped. Start with
  `BEGIN_FRAME_UPLOAD` again and send every strip.

`CODEC_READY` is a hint that some of the work refused with `-EAGAIN` fits now. It doesn't belong to a
command, so its request ID is 0, and it doesn't say which work it means. When it comes, send all
refused work of that codec again: what still doesn't fit gets `-EAGAIN` and a later notice. It can
also come when there is nothing left to send again, and then ignore it.

All programs of a page share 30 MiB for frames sent in parts and for encoded outputs that wait. When
that is full, `BEGIN_FRAME_UPLOAD` returns `-EAGAIN`, and `CODEC_READY` comes once the smallest
refused upload fits, also when another program made the room.

A page can have 32 configurations waiting for the browser's answer, and one program 16. Past that,
`PROBE`, `CODEC_OPEN` with a configuration and `CODEC_CONFIGURE` return `-EAGAIN`. `CODEC_READY`
with codec ID 0, which no codec has, comes when the program can send them again.

`READ_FRAME` returns `-EAGAIN` while its bytes don't fit in the download arena. `CODEC_READY` comes
once the smallest refused read of the codec fits. `arena_read` makes room, and so does the end of a
copy that `RESET` or `CODEC_CLOSE` cancelled. That end has no reply of its own.

Only `arena_write` returns `-EAGAIN` without a `CODEC_READY`, when the upload arena is full. The reply
to each command that used a range names the range, which is free by then. So try again after each
`SUBMIT_ACK`, `STRIP_ACK` and `ABORT_ACK` for a range.

One chunk of sound can give many outputs: WebKit on Apple systems cuts mono sound into pieces of
2048 samples, so 256 KiB of 16-bit mono PCM becomes 64 outputs. All of them are delivered.

A FLAC or Vorbis decoder uses the sample rate and channels in `description`, whatever the
configuration says. A `description` that is missing, short or wrong gives `-ENOTSUP`. For FLAC it
starts with the marker `fLaC` and the block's four-byte header (`80 00 00 22` if no other block
follows), and then come the 34 bytes of STREAMINFO. FFmpeg's `extradata` has only those 34 bytes, so
put the other eight in front.

An AAC decoder keeps its configuration, because HE-AAC may double the rate and the channels. It
gives `-ENOTSUP` if the configured rate times the channels is more than 128 times the rate in
`description`.

One video decoder can have at most 48 frames open, and one sound decoder about 34 MiB of decoded
sound, where an output counts as at least 4 KiB. A program that stops at `-EAGAIN` and sends the
chunks that its codec defines (for all codecs except PCM, A-law and mu-law that is one packet or
frame) doesn't get there. Past the limit that decoder fails with `CODEC_ERROR` and `-ENOSPC`, its
outputs are released, and the other codecs go on.

Replies that don't fit in the completion queue wait and keep their order. Once 256 KiB of them wait,
the program's next commands wait too, so `append` can block until `completions` has read some. A
program with one thread has to read replies between batches of commands that fit in the command
queue, or have another thread that reads. Otherwise it can wait in `append` for room that only its
own reading makes, and a signal doesn't end that wait once part of the batch is written.

`append` waits for room in the command queue. A signal ends that wait with `-EINTR` while nothing of
the command is written, and the program can send it again. Once part of it is written, `append`
finishes first.

## WebGPU presentation

Pass the result of `display.createGraphicsSession(onOpen)` as the `graphics` option to
`runtime.spawn` or `startCommand`. A PTY command has its own policy even when the terminal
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

A program that imports `runtime_gpu` also starts without a graphics session, as a
Linux program linked to GPU libraries starts on a machine without a GPU. All five imports
resolve in every thread image and in the images it spawns, forks or execs. `open` returns
`-ENODEV` and leaves its output alone. No connection ID is valid, so `append`, `completions`,
`payload` and `close` return `-EBADF`, or `-EINVAL` for a span outside memory, as they do for an
unopened connection of a session. The display worker does not start. After a session is revoked,
`open` returns `-EPIPE` in every program that has it, also in one that starts later.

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

`SharedFilesystem.writeFile` accepts options `{ mode?, exclusive?, durable?, ifContent? }`.
`mode` is a POSIX permission integer (`0..0o777`) applied verbatim on creation (`umask: 0`,
default `0o644`); overwriting an existing file preserves its mode and owner. `exclusive: true`
fails with `EEXIST` if the target exists. `ifContent` requests an atomic replace-only content swap
without following a final symlink or creating missing parent directories; it is mutually exclusive
with `exclusive` and `mode` and fails with `EAGAIN` when the entry is missing, non-regular, a
final symlink, or does not match `ifContent`. `chmod(path, mode)` follows symlinks across the full
page namespace, accepts integer modes `0..0o7777` (rejecting `S_ISUID | S_ISGID` everywhere and
the sticky bit on non-directories with `ENOTSUP`), and enforces read-only mounts (`EROFS`).
`remove` removes a path, optionally conditional on its content. `writeFileDurable` writes and
requests a sync. Page operations use the VFS worker host client.

## Process admission

`BrowserProcessBroker` reserves identities and descriptor bindings synchronously, then activates the lazy supervisor. Worker bootstrap receives a compiled module, argv, environment, filesystem connection and optional process transport. Source bytes must pass interruption admission: the interrupt rewriter runs on them at load time, unless the page supplies a [prepared receipt](#prepared-programs) for bytes already instrumented at build time. A precompiled module is accepted only with explicit cooperative execution.

### Prepared programs

A program can be prepared at build time: `wafflify process --receipt` instruments it, runs the
fork transform when it imports `wafflify.suspend`, and writes a receipt beside it. For a registered
command, pass the receipt as `prepared` on a `ProgramDefinition` with `source` or on a
`PackageProgram`. For executable files, give the page's runtime the build receipts at startup.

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
  [copies for `fork`](contributor/program-builds.md#make-the-copies-for-fork-in-the-build).

The loader compiles prepared bytes without the interrupt rewrite and without the cross-reload
store. It still checks and records everything the rewrite path does:

- the bytes' size and SHA-256 against `output`, before the in-page module cache is consulted;
- the profile, from thread inspection of the bytes, against `profile`;
- the instrumentation imports the profile needs;
- the `__wafflify_abi` export against `fork`;
- the module's memory declaration, its thread declaration and its default-launcher summary;
- the format and the tool revision that a packed program names, and the number of its files against `copies`;
- with symbol diagnostics on, the module-name nonce and the source hash and function map.

A mismatch at load time is `ENOEXEC`. When the page loads the program of a package, the start fails with
`EIO` instead, and `onLoad` gets the error with the code `ENOEXEC`.
Prepared bytes can't be prepared again, so a receipt from another revision names the rebuild.

Registration copies the receipt and freezes the copy, so a page that changes its receipt object
afterwards doesn't change what the loader checks. Registration only copies it: a receipt that
isn't plain data, such as one holding a function, or that has a relative address in `copies`, is a
`TypeError` when the program is registered, while a receipt with a wrong shape is a mismatch when the program loads.

A receipt pins the bytes, the way a subresource integrity hash does, but it does not prove they
are the tool's output: that is the page's claim. The import check shows the instrumentation
imports are there, not that the checkpoints are. A prepared module stays interruptible, so the
threaded launcher accepts it where it refuses a cooperative module, and a program whose
checkpoints are missing can't be stopped while it runs CPU-bound code. Use receipts from a trusted build. Guest files cannot supply a receipt.

A symbol sidecar binds to a module whose diagnostics carry its source hash, through the function
map. That holds for both paths: a module rewritten at load time maps its definitions past the
imports the rewriter added.

### Continuation fork

The built-in Preview 1 launcher enables `fork()` for interruptible commands with a checked
`fork: "continuation"` receipt. A command can use private memory or a supervised pthread
module with one shared memory and a validated, guarded initializer. The process must have
a process owner and run without a memory group or graphics grant. The build transforms
`wafflify.suspend` into the code that saves and restores the call stack.

- `runtime_proc.fork_reserve() -> i32` returns zero when the kernel has reserved a hidden child.
  A negative WASI errno tells libc to return `-1` and set `errno` without suspending the caller.
- After capture, the kernel restores the snapshot in a fresh instance. The child stays hidden
  until it reaches the resume point. On success, `runtime_proc.fork_resume() -> i32` returns
  the child PID in the parent and zero in the child. If the kernel rolls back the reservation,
  the parent resumes with a negative WASI errno: `ENOMEM` when the browser has no memory left for
  the child, otherwise `EAGAIN`.

The first `fork` in a page of a program that came without its rewind code, or whose files of it do
not load, downloads `wafflify.wasm`. If that fails or takes longer than 45 seconds, `fork_reserve` returns `-EIO`
(`-29`), as [a spawn does](#process-admission) when a file it needs cannot be fetched, and the page
gets [the reason](runtime-startup.md#files-that-fail-to-load-later). Linux has no direct equivalent,
because its `fork` loads nothing. It keeps `EAGAIN` for a limit and `ENOMEM` for memory, and
other failures keep their own errno, such as `EPERM` from a security module. `EAGAIN` would also
make a shell such as Bash wait and fork again for a file that may not exist.
`fork_reserve` also returns `-EIO` when the browser refuses the rewind code that `wafflify.wasm`
built for the program. That is a bug in Wafflify, and every `fork` of the program fails the same way.

The page also loads its own fork code with the first `fork`. If that file does not load, `fork_reserve`
returns `-EIO` to every program that waited for it, and the next `fork` loads it again.

A threaded caller enters signal deferral before reserve. The main thread or any granted
pthread can call. The process owner admits one attempt per image generation. After capture
it pauses peer writes while the filesystem clones the committed descriptor table and the
page copies the current memory extent. Peers resume before the child starts. A conflicting
attempt or an active external shared-file producer can return `EAGAIN`. The page must fit
the child's full effective shared memory maximum alongside the parent's, or reserve returns
`ENOMEM`.

Only the caller resumes in the child, as its main thread, with its own signal mask and no
pending signals. Until successful `exec`, use only async-signal-safe operations and end with
`exec` or `_exit`. The owner refuses thread creation and another continuation fork, including
after failed `exec`. If the restored pthread routine returns or the caller invokes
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

On an ineligible launch both imports return `-ENOSYS` without reserving a child PID. Importing
the two functions alone does not qualify a command. A module registered with `cooperative: true`
has no receipt. A malformed receipt or an unprocessed `wafflify.suspend` fails earlier at load
with `ENOEXEC`. A command cannot mix these imports with the [Phase 1 interface](#fork-phase-1).

### Idle terminal waits

The optional libc sleep hooks let a single-threaded command with private memory suspend at
a blocking terminal wait. The process keeps its PID and file descriptions. A wake resumes
that process in the same page. The hooks require a prepared continuation with a checked
`__wafflify_prepare_sleep` export to suspend. Other callers keep ordinary blocking behavior.

The page loads its sleep code with the first program that has the hooks. If that load fails,
the spawn or exec fails with `EAGAIN`, and the next one loads again. If the Worker that wakes a
program cannot load its code, the page stops it and wakes the program in another one.

All arguments below are 32-bit integers. Results are signed 32-bit integers.

- `runtime_proc.sleep_read(fd, iovs, iovcnt, nread)` uses the Preview 1 read layout.
  Success writes the count and returns zero. Errors return a negative WASI errno.
- `runtime_proc.sleep_ppoll(in, out, nsubscriptions, nevents, sigmask)` follows
  [masked poll](#masked-poll), including the positive fork landing result.
- Either wait may return `-2048` to its libc hook with the output count untouched.
  Only an eligible terminal read or an indefinite poll for terminal input can yield.
  Neither ordinary Preview 1 imports nor `runtime_proc.ppoll` return this value.
- `runtime_proc.sleep_reserve(arena, len)` checks capacity and reserves the attempt.
  On a negative errno, libc retries the wait without suspending. On zero, the hook
  calls `wafflify.suspend` directly in the same frame.
- `runtime_proc.sleep_resume()` returns zero on resumption, including an aborted
  capture replayed in place. The hook retries the original wait. A temporary poll
  mask stays installed until that retry completes or a handler leaves the wait.

## Booted PID 1 systems, `sync(2)` and `reboot(2)`

`runtime.boot(executable, options)` boots a single real PID 1 init process as the adopted
directory root (`BOOT_REAPER_PID = 1`, `getpid() === 1`, `getppid() === 0`). Boot mode is mutually
exclusive with library `runtime.spawn()`/`runtime.run()`/`runtime.openTerminal()` on the same
runtime instance.

- **Orphan reparenting and live `parent_process_id()`:** In a booted directory, exiting parents
  reparent surviving children (running or confirmed) to PID 1 instead of silently retiring them.
  `runtime_proc.parent_process_id()` reads the live `PROCESS_PARENT` word from the caller's
  directory row, and already-confirmed orphans follow PID 1's live `SIGCHLD` / `SA_NOCLDWAIT`
  policy without exposing auto-reaped rows to `waitpid`.
- **PID 1 signal protection and `kill(-1, sig)`:** In boot mode, unhandled default signals
  (including `SIGKILL` and `SIGSTOP` from userspace) are ignored on logical PID 1 across direct
  `kill`, group/job signals, self-`raise`, timers, mask/disposition changes, and `execve`, while
  installed handlers deliver normally. `kill(-1, sig)` broadcasts to every live logical process
  except the caller and PID 1 (returning `0` when at least one process matched or `-ESRCH` when
  none); library mode preserves `-ENOSYS` for `kill(-1, sig)`.
- **`/dev/console`, guest-owned boot PTYs, and `closeAndDrain()`:** The primary console PTY
  (slot 0) is opened with guest principal `1000:1000` (`0620`), inherited by PID 1 on FDs `0`, `1`,
  and `2` without acquiring a controlling terminal, and exposed at `/dev/console` pinned to its
  initial `(slot, generation)` (returning `ENXIO` once closed). `BootedTerminal.closeAndDrain()`
  hangs up the slave side immediately while letting the master reader drain finite buffered output
  to EOF without retiring the shared boot root.
  When the system stops (PID 1 exits or crashes, `reboot`, `forceStop()`), every terminal the host
  opened ends the same way before `result` settles: all output that a `write` accepted stays
  readable, followed by the end of the stream, also for a host that starts to read later. The stop
  never waits for the host. The stop moves a terminal's unread queue, at most 64 KiB, to its
  `output` stream, behind what a read under way brings (up to 16 KiB); it stays there until the
  host reads it or drops the terminal. `close()` discards the queue, as closing the master does on
  Linux, and `runtime.dispose()` does too. Neither takes back what already reached the stream.
- **`runtime_fs.sync() -> i32`:** Flushes all persistent mounts through `VfsOpcode.SYNC` with
  `fd = -1` (`engine.syncAll()`).
- **`runtime_proc.reboot(cmd: i32) -> i32`:** Returns `-ENOSYS` in library mode, `-EINVAL` for any
  command outside `{ RB_AUTOBOOT (0x01234567), RB_HALT_SYSTEM (0xcdef0123), RB_POWER_OFF (0x4321fedc) }`
  (compared unsigned via `cmd >>> 0`), and `-EBUSY` if PID 1 already exited or shutdown is in
  progress. Otherwise latches the power action on `ProcessOwner`, seals process admission,
  force-retires the booted process tree, and resolves `BootedSystem.result`.

## WASI clocks

The WASI adapter supports REALTIME (0) and MONOTONIC (1). An image that runs in a process
can also read its process's CPU time (2) and the calling thread's (3), described below.
Both clock getters return `EINVAL` (28) for unknown clock IDs, and for 2 and 3 where there is
no process, without changing the output. Invalid output spans return `EFAULT` (21). Every
clock reports a resolution of one microsecond. Poll clock subscriptions accept only 0 and 1;
other clocks produce events with `EINVAL`.

MONOTONIC counts nanoseconds from the same zero in every process. The page's clock is the
reference. Browsers do not promise that two Workers' `performance.timeOrigin` values agree:
Chromium and WebKit work each one out from separate wall-clock and monotonic readings, so a Worker
paused between them stays off by the pause, and a wall clock that was set moves every later
Worker. A Worker therefore asks the page for the time once, when it starts and before any program
runs in it. Its own readings before and after the answer bound how far off it can be. The page then
stays with the Worker for a moment, so that further questions take microseconds, until the bounds are
at most 25 microseconds apart. Every later read is local to the Worker.

A reading never decreases within a Worker. One taken after another process's pipe write is below the
writer's by 200 microseconds at most, coarse browser timers included. When the page or the computer is
too busy to answer quickly, the Worker comes back for up to 64 visits in all and then keeps the best
bounds it has. It sets its clock to the middle of the bounds. wasi-libc maps `CLOCK_BOOTTIME` to
MONOTONIC. An absolute MONOTONIC deadline in `poll_oneoff`, `clock_nanosleep` or
`timerfd_settime` names the same instant in every process.

REALTIME starts from the same reading, so two processes agree on it too, and then follows the
computer's clock. When that is set, or ran on while the machine slept, programs see it at most 10
milliseconds later, and MONOTONIC stays as it is. A deadline on REALTIME is converted when the wait
begins, so a clock that is set afterwards does not move it. Only `poll_oneoff` converts it again, each
time something wakes it before its time.

### CPU time

CPU time is the time an image spends running rather than waiting. Each image measures the
stretches between its waits on its own clock and adds their lengths to its process. A process
keeps its total through `exec`, and a thread's time stays in it after the thread exits. A fork
child starts at zero. After `exec`, clock 3 goes on from the thread that called it, without the
work the runtime does for that thread between reading its clock and accepting the exec. Clock 2
counts that work. Clocks 2 and 3 never go backwards.

`runtime_proc.children_cpu_time(out: i32) -> i32` writes the nanoseconds (u64) used by the
children this process waited for, and by those they waited for. It returns zero or a positive
WASI errno. The Rust core implements this call and reports one child's share through
`waitid` with `WUSAGE`. The TypeScript core returns `-ENOSYS` for the call and zero for that share.
A child that was never waited for, or that an ignored `SIGCHLD` reaped, adds nothing.

Some limits follow from running in a browser:

- The browser doesn't say when the operating system pauses a Worker, so the figures read high
  on a busy machine. There is no separate system time.
- A program awaiting a JavaScript promise counts as running.
- Clock 2 misses another thread's current stretch until that thread waits, reads a CPU clock or
  exits. A thread's time is complete once `pthread_join` returns. A thread that only wakes
  another, for example with `sem_post`, may not have added its stretch yet.
- A thread that computes while its process is stopped counts until its next check for signals,
  where it stops.
- When the runtime ends a Worker from outside (including `SIGKILL`), its last stretch is
  preserved in microseconds in its directory CPU slot until the process owner folds it into the
  process and machine totals. It is never counted twice, and is charged at least as much as
  `/proc` showed for that same stretch while it was open. A `/proc` read between the stop and the
  fold can extend the stretch up to that read.
- In the first moments of a runtime, the owner may still be comparing its clock with the
  filesystem kernel's. The last stretch of a Worker it ends then can come out short, or include
  time the image spent waiting since the owner registered it.
- A `/proc` read that races the stop of a thread can run out of retries. It then leaves out time
  not folded yet, so it can briefly show less than the read before it.
- A borrowed fork child runs in its parent's image until `exec`. Until then its time counts for
  the parent, and it reads the parent's clocks.

## File times

`fd_filestat_set_times` and `path_filestat_set_times` follow `utimensat(2)`. Each time is set
independently: `ATIM` or `MTIM` takes the given value, `ATIM_NOW` or `MTIM_NOW` takes the
filesystem clock, and neither leaves that time unchanged. A time with its `NOW` flag, or an
unknown flag bit, is `EINVAL` (28). With no time selected the call changes nothing. Any change
also sets ctime to the current time. The inode owner or root can set times on a file
without write permission. A read-only mount still blocks the change.

Filestat records report atime, mtime and ctime separately, with the full unsigned 64-bit
nanosecond value a guest set, including across reloads of OPFS workspaces. The
filesystem clock has millisecond granularity. Writes and truncation set mtime and ctime; mode
changes and adding or removing a name set ctime. Reads do not update atime, as on Linux mounted
with `noatime`. Host-facing workspace metadata reports mtime in whole milliseconds.

## Process identity import

### Initial process cwd

Spawn cwd must be absolute, NUL-free and representable as UTF-8. Direct roots set
it with `createRoot({ cwd })` / `reserveRoot({ cwd })`; shared roots set it with
`createWorkerProcessTransport({ cwd })`, and `adoptRuntimeRoot` retains that value
through lazy supervisor activation. Only omitted root cwd defaults to `/`.
Embedders with a real root cwd must pass it at root creation. Children snapshot
`SpawnRequest.cwd` into their existing transport and supervisor record.

### PID

`runtime_proc.getpid: () -> i32` returns the caller's execution handle E. Waits,
signals, jobs and execution ancestry use that handle, including for a thread member.
`runtime_proc.process_id: () -> i32` returns the logical process PID P, and
`runtime_proc.parent_process_id: () -> i32` returns the logical parent PID Q
(immutable creation ancestry in library mode; live `PROCESS_PARENT` in booted
mode, updating to `1` when surviving orphans are reparented to PID 1).
P is positive; Q is zero for a root. All IDs fit a signed i32.

An ordinary child receives a fresh P equal to E and Q equal to its caller's P.
A spawn with `processKind: "thread"` receives a fresh E and copies the caller's whole
P/Q pair, including for nested threads. Omission or `"process"` selects an ordinary
process. Other values return `-EINVAL`. Opaque `worker` payload never selects membership.
The caller cannot choose another process to join. In library mode, parent or leader
collection leaves every admitted pair unchanged (creation ancestry without dynamic
reparenting); in booted mode (`runtime.boot()`), exiting parents reparent surviving
children (leader and all thread rows) to PID 1.

`runtime_proc.thread_id: () -> i32` returns the caller's public task ID T. Its task
files are available through both `/proc/P/task/T` and `/proc/T`. A listing of `/proc` shows
only process leaders. A process leader has T = P = E and keeps that ID across
exec. For the main image of a `processKind: "thread"` row, T = E and P identifies
the group leader. Each shared secondary gets its own positive T, even when it runs
under a thread row. It shares that row's E and P. Signal and wait targets stay unchanged.

The Node and Worker `ProcessABI` constructors use `pid` for E and capture a frozen
P/Q pair from the required `ProcessABIOptions.processIdentity`. For a shared secondary
the managed launcher reads T once from the image's private park lane after the owner
grants entry and the epoch check passes. Without the owner, lane or a valid task ID,
the secondary cannot start. A signal-only Worker has no process identity imports.

All four queries take no arguments and work in a Wasm start section without activating
the supervisor. Each lookup reads a local ID without accessing guest memory, allocating
or sending a service or broker request. The Worker checks activity before and after
the lookup. During a job stop, that check can park the Worker until the job resumes
or terminates. The fork landing guard still applies.

`runtime_proc.thread_id_of: (selector: i32) -> i32` returns the public task ID of
another thread in the caller's program image. The selector is a local ID from
`wasi.thread-spawn`, or `1` for the image's main thread. libc maps its private
initial-thread value to `1` before calling. A local ID means something only in the
current execution row and image generation. Local 2 of a typed row is that row's
second thread, never the group leader's. The query reads no guest memory.

| Condition                                                                     | Result                                        |
| ----------------------------------------------------------------------------- | --------------------------------------------- |
| Pending fork landing                                                          | Traps, as every other import does             |
| Borrowed fork child, or a host without a process owner                        | `-ENOSYS`                                     |
| `selector < 1` or `selector >= 2^29`                                          | `-EINVAL`, before any lookup                  |
| No granted, live thread with that local ID in the caller's current generation | `-ESRCH`                                      |
| Local `1`                                                                     | The row's execution ID E, the main thread's T |
| A shared secondary                                                            | Its T, which `/proc/P/task/T` names           |

The process owner answers in one turn on the caller's own request lane. It checks the
caller's row incarnation, generation and admitting epoch, so an exec seal or exit ends
every answer even before the successor starts. A thread can be found once the owner
grants its start, before its first C instruction. A job stop keeps that binding. The
thread's exit announcement or its retirement ends it before the thread's physical stop. A live
thread has neither announced its exit nor retired. The owner never waits for the
target, reserves nothing and posts no attachment refusal. The caller acknowledges a job
stop while it waits and once the reply is ready, on the same request. A faulted owner
stays a transport error and never reads as a missing thread.

The answer describes that moment only. The thread can exit before the caller uses the
ID, and procfs still checks membership and access on every file operation. A guest
that does not import `thread_id_of` sees no change.

`runtime_proc.thread_kill: (selector: i32, sig: i32) -> i32` is `pthread_kill` (Linux
`tgkill`) within the caller's process. It finds the target thread as `thread_id_of` finds it
and sends `sig` to that thread alone. A `sig` of `0` only checks that the thread exists. The
call reads no guest memory and never runs a handler before it returns: a signal the caller
sends to itself is taken at its next delivery point, like one from another thread.

| Condition                                                                     | Result                       |
| ----------------------------------------------------------------------------- | ---------------------------- |
| Pending fork landing                                                          | Traps, as every import does  |
| Borrowed fork child, or a host without a process owner                        | `-ENOSYS`                    |
| `selector < 1` or `selector >= 2^29`                                          | `-EINVAL`, before any lookup |
| `sig` is not `0`, `1..31` or `34..64`                                         | `-EINVAL`, before any lookup |
| The process selected its exit                                                 | `0`, nothing is sent         |
| The process sealed an exec                                                    | `-ESRCH`                     |
| No granted, live thread with that local ID in the caller's current generation | `-ESRCH`                     |
| Otherwise                                                                     | `0`                          |

The process owner serves the send in one turn, in Linux's order:

- To local `1` the signal is delivered to the process for the main thread alone: no secondary
  takes it, even while the main thread blocks it. Where the process keeps it pending (blocked, or
  handled), the owner records the sender as `sigqueue` does, and `claim_signal`, `sigtimedwait`
  and `signalfd` report `SI_TKILL` (`-6`) with the process ID and uid. This holds for
  `SIGCONT`, `SIGTSTP`, `SIGTTIN` and `SIGTTOU` too. The main image's own `raise`, and the
  `SIGPIPE` its write to a pipe with no reader raises, are sent this way while it blocks the
  signal or once it has started a thread. No secondary can take either signal, and an `exec` by
  a secondary drops both. That `SIGPIPE` reports `SI_USER` (`0`) with the
  process ID and uid, as on Linux. Otherwise, a raised `SIGCHLD` or job-control signal, and any
  `raise` in a booted runtime, take `kill`'s path to the image's own process. The main image
  delivers every other signal it sends itself without the owner, with a sender of `SI_USER` and
  process ID `0`. A repeated send while one is pending keeps the first sender. While the main
  thread blocks the signal, one sent to the process beside it is a second delivery. For the same
  signal number, the main thread takes its own delivery first, then the process's ordinary
  delivery, then queued process records in arrival order.
  While it leaves the signal unblocked, the send still merges
  with a `kill` the process has pending, where Linux delivers both. `SIGKILL` and `SIGSTOP` act on
  the whole process wherever they are sent.
- A stop signal (`SIGSTOP`, `SIGTSTP`, `SIGTTIN`, `SIGTTOU`) discards every pending `SIGCONT`,
  in the process and in each of its threads. `SIGCONT` resumes a stopped process and discards
  every pending stop signal, whatever the target's mask or disposition.
- The owner keeps each secondary's pending signals, with the sender each was sent by, in the
  store that holds the process's and the main thread's, and drops them when the thread announces
  its exit or its image retires. A signal the target does not block and whose disposition ignores
  it is discarded at send. Any other signal becomes pending on the target. Repeated sends while it
  is pending coalesce and keep the first sender, and no other thread ever takes it.
- When the target does not block the signal, a handler runs on the target thread at its next
  delivery point, a terminating default ends the whole process, and a stopping default stops it
  (`SIGTSTP`, `SIGTTIN` and `SIGTTOU` are discarded in an orphaned process group). The main
  image's mask plays no part.

A secondary created by an own-memory member blocks every catchable signal for good, so a
catchable signal sent to it has no effect.

`runtime_proc.thread_exit: () -> i32` announces that the calling secondary thread is exiting.
libc calls it from `pthread_exit`'s last step, after it takes the thread list lock and before it
clears the thread's ID and wakes `pthread_join`. In that same owner turn the thread stops counting
against [the thread limits](#thread-limits) and its task leaves `/proc`. Its signal life ends
with the announcement: `thread_id_of` and `thread_kill` no longer find it, process-directed
signals no longer reach it, and the owner drops every signal still pending on it, so a handler
for a signal queued before the announcement never runs after it. Its own `thread_spawn`, mask,
pending and claim requests return `-ESRCH`. Its image keeps its place in a job stop's quorum and
its fork fence until [the thread has ended](#when-a-thread-ends), and its memory until its Worker
stops. The thread must run no more guest code that depends on being a member of the process, and
libc runs none. The kernel trusts the announcement only with its counts and its signals, never
with memory or Workers.

| Condition                                                                  | Result                      |
| -------------------------------------------------------------------------- | --------------------------- |
| Pending fork landing                                                       | Traps, as every import does |
| Borrowed fork child, or a host without a process owner                     | `-ENOSYS`                   |
| The caller is a main thread, already announced, retired or not yet granted | `-ESRCH`                    |
| The process selected its exit or sealed an exec                            | `-ESRCH`                    |
| Otherwise                                                                  | `0`                         |

## Process groups and sessions

Every process belongs to a process group (`pgid`) and a session (`sid`) stored in the shared
process directory and serialized by the process owner Worker. All
members of a logical process (main image and threads) share one `(pgid, sid)` pair and move
together.

```text
runtime_proc.setpgid(pid: i32, pgid: i32) -> i32
runtime_proc.setsid() -> i32
runtime_proc.getpgid(pid: i32) -> i32
runtime_proc.getsid(pid: i32) -> i32
runtime_proc.kill_group(pgid: i32, signal: i32) -> i32
```

- `setpgid(pid, pgid)`: `pid == 0` names the caller's logical PID; `pgid == 0` names the
  target's logical PID. Returns `0` on success, `-EINVAL` (`-28`) for negative arguments,
  `-ESRCH` (`-71`) when `pid` is neither the caller nor a retained child of the caller, `-EACCES`
  (`-2`) when a parent targets a child whose `exec` has committed, and `-EPERM` (`-63`) when
  moving a session leader, a child in another session, or into a group that has no eligible
  member in the caller's session.
- `setsid()`: creates a new session and process group led by the caller's logical PID and
  returns that PID, or `-EPERM` (`-63`) if any eligible process in the directory already has
  `pgid == caller`.
- `getpgid(pid)` / `getsid(pid)`: `pid == 0` names the caller's logical PID. Returns the
  `pgid` or `sid` directly from the shared directory via its coherence seqlock, `-EINVAL` (`-28`)
  for negative `pid` on `getpgid` (POSIX permits `EINVAL`), `-ESRCH` (`-71`) for negative `pid`
  on `getsid` (matching POSIX/Linux), or `-ESRCH` (`-71`) when no eligible process with that
  logical PID exists in the caller's directory.
- `kill_group(pgid, signal)`: `pgid == 0` targets the caller's current process group. Delivers
  `signal` (or probes when `signal == 0`) once per logical process in the group, excluding the
  runtime root. Only the live leader can take a catchable signal. If it exits, no other member
  takes its place. `SIGKILL` and any terminating catchable delivery retire every execution row of
  each targeted logical process (including typed threads in independent jobs). Returns `0` when
  at least one eligible target matched, `-EINVAL` (`-28`) for negative `pgid` or invalid signal,
  or `-ESRCH` (`-71`) when no eligible member exists in the group. Stop signals (`SIGSTOP`,
  `SIGTSTP`, `SIGTTIN`, `SIGTTOU`) and `SIGCONT` route through the process owner's logical stop
  state machine for each matched logical process.
- Membership visibility: in-flight reservations, running processes, and unreaped exited or
  signaled zombies retain their `(pgid, sid)` membership and keep their process group alive
  until reaped; `start-failed` rows never join a group and are invisible to `getpgid`, `getsid`,
  `setpgid`, `setsid`, and `kill_group` while keeping their wait status. Like `kill`,
  `probe_process`, and `process_id`, these five imports are provided by `ProcessABI` (for
  managed runtime processes); a custom `ProcessService` that omits them returns `-ENOSYS` (`-52`).
- Spawn attributes: `SpawnRequest` accepts optional `pgroup?: number` (`0` makes the child lead
  its own group in the parent's session; a positive integer joins an existing group in the
  parent's session) and `setsid?: boolean` (`true` makes the child lead a new session and
  group; `setsid: false` normalizes to unset). Supplying both effective attributes returns
  `-EPERM`; supplying either effective attribute on `processKind: "thread"` returns `-EINVAL`;
  invalid or foreign-session `pgroup` returns `-EPERM` (or `-EINVAL` if negative or
  non-integer). Validation runs before `SPAWN_FDS` and is re-checked atomically at directory
  commit so concurrent group changes and exits never publish an invalid membership.

## Descriptor kind import

`runtime_proc.fd_kind(fd: u32) -> i32` looks up the caller's current descriptor table
and returns the underlying resource's kind, or `-EBADF` (`-8`) for an invalid,
closed or never-opened fd. It is nonblocking and non-consuming: it reads no payload,
does not retain the endpoint or change the shared cursor, and requires no descriptor rights.
Inherited, duplicated and remapped bindings report the real underlying resource, not a
kind inferred from WASI preview1's filetype (which has no FIFO value).

| Value | Kind                                |
| ----: | ----------------------------------- |
|     0 | Other / unknown                     |
|     1 | Pipe (either runtime_proc endpoint) |
|     2 | Terminal                            |
|     3 | Regular file                        |
|     4 | Directory                           |
|     5 | Socket stream                       |

These values are append-only: existing numbers must never be reused or renumbered.
Guests must not interpret preview1 `UNKNOWN` as a pipe.
The shared `ProcessABI` exposes the import in host and worker process adapters;
the browser's signal-only worker namespace also exposes it without activating the
process service. The descriptor number itself (including stdio 0, 1 and 2) never
determines its kind.

### Poll state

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
does. A failed event is marked too: a closed descriptor is `NVAL` and one without the poll right is
`ERR`.

- A pipe or FIFO reports its whole state as Linux's `pipe_poll` computes it, whichever direction
  was subscribed. A reading end reports `IN` while bytes are queued and `HUP` once no writer is
  left. A writing end reports `OUT` while the buffer has room and `ERR` once no reader is left.
  The Preview 1 hangup bit remains set on reader loss.
  Without `FileSystem.descriptorControl`, stdio has both read and write rights. A `PipeEndpoint`
  writer supplies its own `Readiness.poll` when the last reader closes. Custom pipe streams
  should also supply this field when the descriptor rights do not identify the open end.
  A `Stream` with `kind: "pipe"` reports its queued bytes in `Readiness.nbytes`. One that
  omits it reads as drained once its writers close.
- A pseudoterminal end reports its whole state as `n_tty_poll` computes it. The master is `IN`
  while output is readable, `OUT` while its input has room, with or without a slave, and
  `HUP` once the last slave closed. A slave whose master closed is `IN | OUT | ERR | HUP`, as
  `hung_up_tty_poll` reports it. The terminal table sets this state in `Readiness.poll`.
- A stream socket, kernel or Preview 1 host, reports its whole state as Linux's `tcp_poll` and
  `unix_poll` compute it. It is `IN` while bytes wait or once its receives are shut, by the peer's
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
  In the Rust core, a full loopback TCP backlog leaves the connection pending. A nonblocking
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
  The TypeScript core also returns `EAGAIN` on a full TCP backlog or a send timeout there.
  A connecting socket reports nothing, and a listening socket only `IN`, while a connection waits.
  A datagram socket is `IN` while a datagram waits or once its receives are shut, `OUT` while it
  can send, `HUP` once both directions are shut, and `ERR` while an error waits, which does not
  make it `IN`, as `datagram_poll` reports.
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

Guests open and configure POSIX pseudoterminal pairs through the process owner's single
terminal subsystem (`proc/tty/`):

- `runtime_proc.tty_openpt(flags: i32, out_fd: i32) -> i32`:
  Allocates a new locked pseudoterminal master, writes its descriptor number at `out_fd` (`u32 LE`),
  and returns `0` or `-errno`. Supported `flags` bits are `1` (`O_CLOEXEC`), `2` (`O_NONBLOCK`),
  `4` (`O_NOCTTY`), and one of `8` (`O_RDONLY`) and `16` (`O_WRONLY`), without which the descriptor
  reads and writes; other bits return `-EINVAL` (`-28`). Out-of-bounds `out_fd` returns
  `-EFAULT` (`-21`) without allocating a slot. Returns `-ENOSPC` when all PTY slots in the root's
  `TtyTable` (`64` for command scopes, `128` for bounded roots, `256` for desktop roots, up to
  `1,024`) are live.
- `runtime_proc.tty_open_peer(master_fd: i32, flags: i32, out_fd: i32) -> i32`:
  Opens the slave peer of `master_fd`, writing the new descriptor number at `out_fd` (`u32 LE`)
  and returning `0` or `-errno`. Fails with `-EIO` (`-29`) while the pair is locked (`TIOCSPTLCK`),
  `-ENOTTY` when `master_fd` is no terminal, `-EIO` when it is one but no master (`-ENOTTY` in the
  core in TypeScript), `-EBADF` for a closed descriptor, or `-EINVAL`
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
  `FIONREAD` also works on a pipe or FIFO. As on Linux, both ends give the pipe's unread bytes,
  also while the pipe is full or its other end is closed. Any other request on a descriptor that is
  not a terminal returns `-ENOTTY`.
  Returns `0` (or the new fd for `TIOCGPTPEER`) on success, or `-errno`.

Both master and slave endpoints report `fd_kind === 2` (`terminal`), WASI `fd_fdstat_get`
filetype `FT_CHAR` (`2`), share open-description `FDFLAG_NONBLOCK` across `dup`/`spawn`/`exec`
aliases, support blocking and nonblocking WASI `fd_read`/`fd_write` and `runtime_proc.read`/`write`,
and publish readiness and wake notifications in the root's shared `TtyTable`.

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
  slave descriptor (`chmod`, `fchmod`) ask the process owner to change the slave's mode, keeping
  the low 12 bits of the unsigned mode. `/dev/console` reports its backing slave's owner and mode,
  so changing it by path or by descriptor changes that slave. Only the slave's owner or root may
  (`EPERM`, 63, otherwise); a caller outside the tty group cannot set `S_ISGID`. Terminal
  descriptors carry the mode-setting right for this. Changing the mode of
  `/dev/ptmx`, `/dev/tty` or another terminal fails with `EROFS` (69), by path and by descriptor.
  On a terminal, `chown` succeeds if both IDs are `-1` or if the caller owns the terminal and
  leaves its owner and group unchanged. Otherwise it fails with `EPERM`.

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
`EAGAIN`, and slave poll clears `POLLOUT`. Input continues. Echo waits in the same 64 KiB ring.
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
  ignored or blocked). `TIOCSPGRP` of an orphaned process group returns `-ENOTTY` instead, as on
  Linux.
- Closing the last PTY master sends `SIGHUP` and `SIGCONT` to the session leader. When the leader
  exits, the former foreground group gets both signals. Acquiring another controlling terminal
  clears the saved group. If the leader exits with a PTY still attached, its foreground group
  gets `SIGHUP`. A newly orphaned stopped group also gets `SIGCONT`.
- A process group becomes newly orphaned when its last member whose parent lives in a different
  process group of the same session exits or leaves the group. If the newly orphaned group contains
  at least one stopped logical process, the process owner sends `SIGHUP` followed by `SIGCONT` to
  the group.

## Descriptor flags and duplication

Each binding in a process's descriptor table carries a close-on-exec flag. It belongs to the
binding, not to the shared open description, so duplicates and other processes keep their own.

```text
runtime_proc.pipe2(out_ptr: i32, flags: u32) -> i32
runtime_proc.fd_dup(fd: u32, target: u32, flags: u32) -> i32
runtime_proc.fd_cloexec(fd: u32, mode: i32) -> i32
runtime_proc.fill_stdio(fd: i32) -> i32
```

Flag bit 0 is close-on-exec. `runtime_proc.pipe(out_ptr)` is `pipe2(out_ptr, 0)`, and
`runtime_proc.dup(fd)` creates a binding without the flag. `pipe2` sets the flag on both ends
before it returns. Other `pipe2` flag bits return `-EINVAL` (`-28`).

On an anonymous pipe, `O_NONBLOCK` belongs to the open description of one end.
A change through `fcntl(F_SETFL)` or Preview 1 `fd_fdstat_set_flags` affects subsequent
calls through every duplicate and thread sharing that description. The other end keeps
its own flags. An empty read with a writer open or a write that cannot make progress on
a full pipe returns `EAGAIN` while the flag is set. Clearing it restores blocking for
subsequent calls. Each descriptor still needs its own `FD_FDSTAT_SET_FLAGS` right to
change the flag. `runtime_proc.pipe` grants that right on both ends.

A process holds at most 4096 descriptors, numbered 0 to 4095: the kernel allocates every number
below that limit and keeps the numbers above it for the runtime's own descriptors, which guest
calls cannot reach. A descriptor table without a kernel numbers up to `0x7fffffff`.

`fd_dup` uses bit 1, EXACT, to choose between two forms. Without EXACT it binds the lowest free
descriptor at or above `target`, as `F_DUPFD` does. A `target` at or above `RLIMIT_NOFILE`'s soft
limit, even 0, returns `-EINVAL`, where `runtime_proc.dup` returns `-EMFILE`, and a valid `target` with no free descriptor at or above it returns `-EMFILE`
(`-33`). With EXACT it binds exactly `target`, as `dup3` does. The new binding is in place at
`target` before the replaced binding's close cleanup and release run; both always run, and a
failure in either goes to the table's teardown owner and does not fail the call. An EXACT `target` at or above the soft limit returns `-EBADF` (`-8`), and `target == fd` returns
`-EINVAL`, because a same-number `dup2` changes nothing and libc answers it itself. The new
binding has the flag only when bit 0 is set. It shares the source's description and rights,
but not its preopen metadata. A closed `fd` returns `-EBADF`, and other flag bits return
`-EINVAL`.

When another thread replaces `fd` during a call, for example with `dup2`, the call acts on the old
description or the new one, as on Linux, and a call that had to wait stays on the description it
started with. The call fails with `-EBADF` only after 64 replacements in a row, each just before the
request reached the kernel. This holds for the calls here, for `fd_read` and `fd_write` on a pipe
or a terminal, for `fcntl`'s flag changes and for the event and epoll calls. Socket calls are the exception: they
return `-EBADF` when the socket was replaced once before the request reached the kernel.

A read or write that finds its pipe or terminal ready asks the kernel nothing. In a program that can
start threads, one that has to wait asks the kernel to hold its descriptor: after about a
millisecond on a pipe, at once on a terminal, and before the first part of a write that goes in
parts. It stays on its pipe or terminal from the kernel's answer on. Until then nothing has moved,
and the call acts as if it had started after the change: it moves to the new description, or returns
`-EBADF` when another thread closed the descriptor, even if a duplicate keeps it open. Linux stays
on the old pipe or terminal in both cases.

`fd_cloexec` mode `0` clears the flag, `1` sets it, and `2` returns it as `0` or `1`. Other
modes return `-EINVAL`, and a closed `fd` returns `-EBADF`. Preopened directory descriptors
remain non-close-on-exec when mode `1` is requested (returning `0` with mode `2` still
reporting `0`) so POSIX descriptor-hygiene sweeps such as login-shell startup cannot strip the
WASI root preopen across `exec`; explicit `close`, `closefrom`, and omitting the preopen from
explicit-fd `exec` continue to revoke preopens, and duplicates of a preopen are ordinary
descriptors that honor `FD_CLOEXEC`. These calls do not wait.

A language runtime that needs all three standard streams can call `fill_stdio` for each
missing descriptor. It binds a read-write null device at exactly fd 0, 1 or 2. Reads return
EOF and writes discard their bytes. It grants no directory rights, opens no path and leaves
the launch snapshot returned by `inherited_fd` unchanged. An existing binding keeps its
rights and flags, even when another thread installs it first. Both cases return zero.
Other numbers return `-EINVAL` and a reserved slot returns `-EBUSY`. Ordinary launches
still leave unbound standard descriptors closed.

`spawn` and `exec` drop every `{ parent, child }` binding whose `parent` descriptor has the
flag, before anything else reads the request. A program that wants such a descriptor in the
new image duplicates it to a descriptor without the flag first, as `dup2` does on Linux. New
bindings in the child or successor start without the flag. The flag is set inside the call
that creates or duplicates the binding, so no `spawn` or `exec` can see a binding before its
flag. Plain Preview 1 `path_open` takes no close-on-exec flag. A libc caller that wants the
descriptor marked from the start uses `runtime_fs.path_open_mode` with oflags bit 64.
A separate `fd_cloexec` call changes an existing binding. Another thread can spawn between
two calls.

## Inherited descriptor list

`runtime_proc.inherited_fd(index: u32) -> i32` returns the `index`th descriptor the process
started with, in ascending numeric order, or `-ENOENT` (`-44`) past the end. The list is a
snapshot taken in the worker after launch bindings are installed (and after an executor's
`beforeBindings` hook) and before instantiation: open stdio and every `runtime_proc` binding at
its child number, excluding preopened directories. Later `dup`, open or close calls do not
change it. It reports numbers only; use `fd_kind` for the kind and `dup` to take a reference.
Programs that forward descriptors to a child or resolve `/dev/fd/N` use this list instead of
probing a descriptor range. Sparse bindings cost one entry each. Runtime child workers start
with stdio closed unless a binding targets fd 0, 1 or 2; a page-root worker retains its default
stdio terminals.

## Reopen an existing descriptor

`runtime_proc.fd_reopen(fd: u32, oflags: u32, fdflags: u32, rights_base: u64, out_fd_ptr: u32) -> errno`
returns **positive WASI errno**, or zero after writing the lowest free fd as a little-endian
`u32`. The output span is checked before opening or truncating anything (`EFAULT`, 21).
`oflags`, `fdflags` and rights use the same bits as preview1 `path_open`; inheriting rights
are zero for this import. `fd_kind` on success reports the source's kind.

For regular files, the new description retains the same inode, even after unlink, starts
at offset zero, and owns its flags independently of the source description. `TRUNC` resizes
the inode to zero, `APPEND` selects EOF for each write, and fdstat retains `NONBLOCK`.
`path_open` takes `DSYNC`, `RSYNC` and `SYNC`: with any of them, `fd_write` and `fd_pwrite` to a
regular file return when the bytes are saved, or with the error that kept them from being saved. The
file has the bytes in both cases, and no signal ends that wait. As on Linux, `fd_fdstat_set_flags`
leaves these three as they are. `CREAT` or `EXCL` returns `EINVAL` (28), `DIRECTORY` returns `ENOTDIR`
(54), and unknown flag bits return `EINVAL`.

A regular-file reopen is a fresh open of the inode, and the filesystem's open decides its
[access](permissions.md) as Linux's `may_open` does: from the caller's uid and groups, the inode's
owner and mode, and the mount. A write-only descriptor can reopen for reading when the inode
permits reading. A write or `TRUNC` open of a file on a read-only mount fails with `EROFS` (69),
before the mode is consulted, as on a read-only Linux filesystem; a write or `TRUNC` open the mode
refuses fails with `EACCES` (2). The same rules answer an open by name. After those inode and
mount checks, the kernel still checks the source descriptor's own rights: a reopen asking for
access they do not cover fails with `EACCES` (2), so reopening never widens a descriptor whose
rights were narrowed. A write open (the libc's `O_WRONLY` or `O_RDWR`, which
`path_open_mode` carries) or a `TRUNC` open of a directory fails with `EISDIR` (31) on any mount,
by name or through a descriptor name. `O_DIRECTORY` on a regular file fails with `ENOTDIR` (54)
before access is checked. The caller needs `PATH_OPEN` in the process root grant or, for a
plain Preview 1 image, on its live slash preopen. Every requested right must fit its inheriting
rights. `TRUNC` also requires `PATH_FILESTAT_SET_SIZE`.
The source descriptor must also carry any requested [mode-mutation rights](#inode-mode-mutation)
in the corresponding base or inheriting mask. Missing root authority or a missing right returns
`ENOTCAPABLE`, errno 76.

Pipes, terminals, sockets and directories receive a new binding to the **same** description, like
`dup`, rather than a new cursor or flags. Requested rights must fit the source's rights
(`EACCES`); directory truncation returns `EISDIR` (31). Invalid or closed descriptors
return `EBADF` (8). Both process adapters and signal-only browser workers expose the import;
it does not require a spawn or process-service activation.

### Descriptor path behaviour

WASI `path_open` recognizes `/dev/fd/N`, `/proc/self/fd/N`, `/dev/stdin`, `/dev/stdout` and
`/dev/stderr`, plus normalized relative equivalents, only through the `/` preopen or a
directory binding for the filesystem root. Other directory bindings use ordinary filesystem
resolution. Root and any existing real ancestor directories still require search permission;
absent ancestors belong to the virtual namespace. Traversal checks components before processing
`.` or `..`; absolute link targets and `..` follow the [symbolic link rules](#symbolic-links)
of ordinary filesystem resolution. A trailing slash or `/.` requires a directory source
(`ENOTDIR`, 54, otherwise), before any truncation. They resolve against the **calling process's
current descriptor table**, including inherited/remapped stdio and fd 3 when the root preopen
has moved. They use the same reopen operation, while also checking the path-open directory's
rights and the requested inheriting rights. A missing descriptor returns `ENOENT` (44), not
`EBADF`. `N` is a decimal number without a leading zero, as Linux's `name_to_int` reads it, so
`/dev/fd/03` names no descriptor and returns `ENOENT` too. On Linux each name is a symbolic link to an open file, and opens treat it as one.
`O_CREAT` opens it without creating anything, `O_CREAT | O_EXCL` returns `EEXIST` (20), and
`O_CREAT | O_DIRECTORY` returns `EINVAL` (28) here as on every name. An open without the follow
flag finds the link, unless a trailing slash follows it, and fails as it does on any
[final link](#symbolic-links): `ENOTDIR` (54) with `O_DIRECTORY` and `ELOOP` (32) otherwise.
`path_filestat_get` with the follow flag looks a name up as `path_open` does and reports what
`fd_filestat_get` reports for the descriptor, as following Linux's `/proc/self/fd` links reaches
the open file. A stat without the follow flag reports the link itself, devfs's or procfs's
(below), or `ENOENT` (44) where the filesystem has no entry at the name; a trailing slash makes it
follow. `runtime_fs.path_access` of a descriptor name checks what a path to the descriptor's inode
needs, as Linux's `access("/proc/self/fd/N")` does, not the descriptor's access mode. For a pipe, a
socket or a terminal it asks the mode and the owner that `fd_filestat_ext` shows: a pipe has mode
`0600` and belongs to whoever made it, so `X_OK` fails with `EACCES` (2), and a socket has `0777`.
`/dev/null` is the null device for `path_access` and `path_filestat_get` only where the filesystem
has no entry there. With no filesystem entry at `/dev/null`, `path_filestat_get` reports what
`fd_filestat_get` reports for an opened `/dev/null`, with or without the follow flag: a character
device (filetype 2) numbered 1:3 with mode `0666`, size 0 and one fixed inode on the device
number of the runtime's own files, described with [file identity](#file-identity). When the
entry there is a character device numbered 1:3, such as devfs's node, every null device descriptor
is that node: `fd_filestat_get` of one, however it was opened, inherited or passed, reports what
`path_filestat_get` of the name does, as Linux reports the device node's inode. `fd_filestat_get`
looks the name up when it runs, through the same lookup `path_filestat_get` uses. Any other entry
there, such as a regular file, leaves the descriptor on the runtime's own null inode, while
`path_filestat_get` reports the entry.
`runtime_fs.path_open_cooperative` does the same when it confirms an alias. `O_TRUNC` empties a
regular file and leaves a terminal, pipe, devfs device such as `/dev/zero` or `/dev/full`, or other
stream alone, so a shell's `echo x > /dev/stderr` works and `O_WRONLY | O_TRUNC` opens
`/dev/full`, whose write then fails with `ENOSPC` (51). As on Linux, `O_TRUNC` asks for write
permission on the file (`EACCES`, 2, otherwise) and empties it even in a read-only open, in
`path_open` and spawn open actions alike. A file of more than 1 MiB is emptied in several steps, and
others can use the files between two of them. The call stays with the file that its path led to
first, also when that file is renamed, removed or replaced meanwhile. `fd_pread` of a devfs device
reads what `fd_read` reads: zeros from `/dev/zero` and `/dev/full`.

Devfs installs Linux's symbolic links for these names: `/dev/fd` to `/proc/self/fd`, and
`/dev/stdin`, `/dev/stdout` and `/dev/stderr` to `/proc/self/fd/0`, `1` and `2`. `path_readlink`
and an unfollowed stat see them, and procfs's `/proc/<pid>/fd/N` links behind them, whose text names
the open file as Linux's does ([`/proc` and `/dev`](reference/procfs-devfs.md)). Every lookup that
follows one resolves the descriptor in the calling process's table as above, however the name was
reached: spelled out, mid-path or as a user symlink's target. The kernel never follows a descriptor
link for a guest, and a walk through `/dev/fd` treats it as the descriptor directory, not as a link
it follows.

`Wasi` neither checks an open's access nor truncates for an `O_TRUNC` open itself. A `FileSystem`
given to `new Wasi({ fs })`, such as one an embedder passes through
`@waffle-os/runtime/adapter/worker`, receives the access as `access` and the flag as
`truncate: true` in the intent of `retain`, `reopen` or `create`. In that same open it must refuse
an access the caller lacks (`EROFS` on a read-only mount, `EACCES` from the inode's mode), empty a
regular file, and leave a device, FIFO or other kind untouched. Waffle's kernel-backed filesystem
does this in the kernel's open.

A `wasi-libc` pathname open requests rights derived from the root preopen's inheriting mask,
which includes both extended [mode-mutation rights](#inode-mode-mutation). When `path_open`
reopens a regular-file descriptor alias, Waffle keeps requested mode-mutation bits that the
source descriptor holds in the corresponding base or inheriting mask. The other requested
rights still need authorization from the current process root grant and inode policy. Explicit
`runtime_proc.fd_reopen` calls return `ENOTCAPABLE`, errno 76, when the source descriptor
lacks a requested mode right.

A regular-file stdout/stderr opened with `APPEND` does not force a later reopen to append.
For example, redirecting `echo x >/dev/stderr` with `TRUNC` leaves exactly `x\n`, even when
stderr's original description had `APPEND`. Reopening with `APPEND` (`>>`) preserves old
bytes and appends `x\n`. Neither operation advances the source description's offset or
changes its flags. Pipes and terminals keep shared-stream behaviour.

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

- `path_readlink` returns the target exactly as written, or as much of it as there is room for. The
  core in Rust fails with `EINVAL` when `buf_len` is 0, as Linux does.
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
  missing source is `ENOENT` (44) whatever the new name is. A `path_open` or
  `runtime_fs.path_open_cooperative` with `O_CREAT` of a name ending in `/` creates and follows
  nothing. Once its parents resolve it returns `EISDIR` (31) whatever the last component is,
  including `/dev/null` and the other virtual entries, except that a last component of `.` or
  `..` with `O_EXCL` returns `EEXIST` (20).
- For `path_open`, a path that reaches `/dev/null`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`,
  `/dev/fd/N` or `/proc/self/fd/N` through a link or `..`, from any directory, opens the same
  virtual entry as spelling that path out; a physical file at one of those paths never stands
  in for it. Lookups continuing below a directory descriptor's alias (`/dev/fd/N/name`) use
  that directory and its real parent, within the same 40-link budget.

### Synthetic `/etc` files

Waffle serves these read-only files in `/etc` from one table, without storing them:

| Path               | Served on               | Contents                                                                      |
| ------------------ | ----------------------- | ----------------------------------------------------------------------------- |
| `/etc/hosts`       | every root              | `127.0.0.1 localhost` and `::1 localhost ip6-localhost ip6-loopback`          |
| `/etc/resolv.conf` | every root              | `nameserver 127.0.0.1` and `options timeout:5 attempts:2`                     |
| `/etc/services`    | every root              | common ports from the IANA service name registry                              |
| `/etc/machine-id`  | roots with a machine ID | `machine-id(5)`: 32 lowercase hexadecimal characters and a newline (33 bytes) |

- **Machine ID:** Set explicitly via `filesystem.machineId` / `WasiOptions.machineId`. A memory
  root without one gets a random value for the runtime's lifetime. A persistent root has a
  machine ID, and so serves `/etc/machine-id`, only when `filesystem.machineId` is set. Every lane
  the runtime creates carries the same value, so all workers and spawned processes observe it,
  and the page reads it from `runtime.filesystem.machineId`.
- **File shape:** Each is a regular file with mode `0444`, one link, zero timestamps, its own
  inode number outside every backend's range, and the size of its contents.
- **Empty root preserved:** No `/etc` directory or file node is created in the VFS tree.
  `stat("/etc")` still returns `ENOENT` unless a physical `/etc` exists. Directory listings never
  show the synthetic files, including a listing of a physical `/etc`, and with no physical
  `/etc` any other name in it returns `ENOENT`.
- **Physical override:** Unlike `/dev/null`, a real file or symlink at one of these paths always
  takes precedence, as a whole: a physical `/etc/hosts` replaces the synthetic one and nothing is
  merged. If a physical `/etc` directory exists without the entry, both `/etc/<name>` and
  `openat(etcFd, "<name>")` serve the synthetic file while still enforcing `/etc`'s search
  permissions.
- **WASI & host calls:** `path_open` (read-only), `path_filestat_get`, `path_permissions_get`,
  `path_probe`, `path_realpath`, `fd_fdstat_get`, `fd_filestat_get`, `fd_read`, `fd_pread`,
  `fd_seek`, `fd_tell`, `fd_dup`, `fd_reopen`, and `runtime_proc.fd_kind` (returns `3`, regular
  file) all support the synthetic files. Write, truncate (`O_TRUNC`), and `fd_filestat_set_size`
  return `EACCES` (2); `O_CREAT | O_EXCL` returns `EEXIST` (20); `O_DIRECTORY` or a trailing slash
  returns `ENOTDIR` (54).
- **Descriptors:** An open synthetic file is one open description: `dup`, spawn inheritance,
  descriptor transfer and the process's other threads share its offset, while `/dev/fd/N` and `fd_reopen` open the file again at
  offset 0, including in a spawn's staged actions. A spawn request names an inherited synthetic
  file by its table entry, and the process owner regenerates the contents from the root, failing
  with `EINVAL` when the root does not serve that file. A transfer between workers carries the
  contents, and the receiver refuses contents that no root serves for that file.

The same rules hold on every filesystem backend, since they all resolve through one tree.
Any other preopen layout, such as `/` mapped to a subdirectory or only non-root preopens,
keeps each lookup beneath the directory it starts from: an absolute target or a `..` that
would leave it returns `EPERM` (63).

## Cooperative descriptor opens

Guests with a logical descriptor table use these `runtime_fs` imports. Both return zero on
success or a positive WASI errno.

```text
path_open_cooperative(dirfd:u32, dirflags:u32, path_ptr:u32, path_len:u32, oflags:u32,
                      rights_base:u64, rights_inheriting:u64, fdflags:u32,
                      expected_alias:i64, out_ptr:u32) -> i32
fd_reopen_alias(fd:u32, oflags:u32, fdflags:u32, rights_base:u64, out_fd_ptr:u32) -> i32
```

`path_open_cooperative` requires the live `/` preopen backed by the filesystem root and a
relative POSIX byte path free of NUL bytes. It validates the pathname and the full eight-byte
result span before lookup. Directory search permissions and the symlink limit apply to
the original components. The filesystem holds the final inode and parent through the open.

An `expected_alias` of `-1` requests an ordinary open. Its result is two little-endian
`u32` words `[0, fd]`. Ordinary lookup includes `/dev/null` and the synthetic `/etc` files.

An `expected_alias` in `0..0xffffffff` confirms a direct logical alias and returns
`[1, logical]`. Direct aliases include `dev/stdin`, `dev/stdout`, `dev/stderr`, `dev/fd/N`,
and `proc/self/fd/N`, with repeated slashes or interior dots allowed. Confirmation rejects
`O_CREAT` and `O_EXCL` and performs no open or truncate. A mismatched or indirect alias
returns `ENOTCAPABLE` (76). Alias continuation or a trailing slash returns `ENOTDIR` (54).
A backend without guarded lookup support returns `ENOTSUP` (58).

After confirmation the guest resolves the logical number in its own table and passes the
retained endpoint’s WASI descriptor to `fd_reopen_alias`. Reopen checks the root grant’s `PATH_OPEN` and inheriting rights, plus `PATH_FILESTAT_SET_SIZE` for truncation.
It rejects create and exclusive flags. Regular files reopen at offset zero with inode
access checks. Streams and virtual files intersect rights with the source description.
Standard Preview 1 `path_open` retains its four-byte result and process descriptor semantics.

## Executable access queries

`runtime_proc.exec_access(path_ptr: i32, path_len: i32, cwd_ptr: i32, cwd_len: i32) -> i32`
checks whether `path` is currently admissible for execution from `cwd` without loading or
compiling a module, opening descriptors, or launching a process. `path` must be non-empty,
valid UTF-8, and NUL-free; `cwd` must be valid UTF-8, NUL-free, and either empty (`""`,
resolving relative paths against the caller's live kernel working directory) or absolute
(starting with `/`). Out-of-bounds memory spans return `-EFAULT` (`-21`); invalid UTF-8,
empty `path`, NUL bytes, or a non-empty relative `cwd` return `-EINVAL` (`-28`). Phase 1
`fork()` child mode returns `-ENOSYS` (`-52`).

The query runs the same live `ExecutableRegistry.check(...)` policy as `spawn` and `exec`
(including `CommandPrograms`, `noexec` mounts, symlink/shebang depth and cycle checks, and
raw VFS `\0asm` header detection) and returns `0` or a negative WASI errno: `-ENOENT` (`-44`),
`-EACCES` (`-2`), `-ENOTDIR` (`-54`), `-ELOOP` (`-32`), `-ENOEXEC` (`-45`), `-EINTR` (`-27`),
`-ESRCH` (`-71`), `-ENOSYS` (`-52`), `-ENOTSUP` (`-58`), `-EAGAIN` (`-6`), or `-EIO` (`-29`).
For a file whose contents are still pending, the query checks permissions, mount policy and
bindings without starting a download. An unbound file can pass before its format is known.
An empty file whose contents are available still fails the format check. A real launch waits for
the bytes and checks the Wasm header or script interpreter under the caller's policy.
`spawn` and `exec` revalidate the live file and binding at commit.

Worker guests submit `exec_access` over an 8-byte shared completion cell owned by
`WorkerProcessClient` and wait on
the process directory wake word using sample-before-check ordering with no timer backstop. A query
that a signal handler makes while another one still waits gets its own cell. A cell is used again only
after its query has read the answer. The wait can be for a [download](#signals-during-a-download), so a deliverable handled signal runs its handler
while the query stays in flight. Only a signal that ends such a wait cancels the pending cell,
detaches it so no unsettled cell is reused, and returns `-EINTR` (`-27`). So does a signal whose
dispatch is deferred or capped. Fatal signals unwind immediately. The broker bounds total in-flight VFS
`exec-access` queries per process (including cancelled queries still settling in the VFS) to 8,
returning `-EAGAIN` (`-6`) when full, and aborts in-flight checks on revocation, image
replacement, or disposal.

In-process synchronous hosts with a non-VFS standalone `ExecutableRegistry` evaluate
`exec_access` synchronously via `execAccessSync`; in-process JavaScript embedders query
`ProcessSupervisor.execAccess(pid, path, cwd)`. A relative `path` with an empty `cwd` resolves
against the caller's filesystem context, which the process table does not know: the embedder
passes it as the `filesystemContextKey` option (for a `WorkerProcessBroker`, its
`filesystemContextKey(transport)` option), and without it such a query returns `-ENOTSUP` (`-58`).
Absolute paths need no context. An unmigrated single-thread in-process Wasm
guest running against an async VFS receives `-ENOTSUP` (`-58`); migrate such guests onto a
Worker host (`WorkerProcessClient` + `WorkerProcessBroker` / `BrowserProcessBroker`). Poll
subscription kind 5 is retired and returns `-EINVAL` (`-28`).

## Start records

`runtime_proc.exec(ptr: i32, len: i32) -> i32` and `runtime_proc.spawn(ptr: i32, len: i32) -> i32`
take a record of little-endian 32-bit fields. Its length says which record it is: 12 bytes for `exec`,
36 bytes for `spawn`. Longer requests are the JSON of programs that were built with an older libc.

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
Exceeding either limit gives `-E2BIG`.

The child begins its session or joins its group before its file actions run. `spawn` returns the
pid once the child's program has started. If it cannot start, `spawn` returns the error and leaves
no child to wait for.

## Process image replacement

`runtime_proc.exec(ptr: i32, len: i32) -> i32` replaces the calling process's
executable. The UTF-8 JSON request is `{ executable, argv, env, cwd, fds?, exactDescriptors? }`, with
the same executable lookup, shebang handling, argument rewrite, environment policy,
and `{ parent, child }` descriptor bindings as spawn. The environment and descriptor
list are complete. Supplying `job`, `jobLifetime`, `worker`, `processKind`, `cgroup`, `pgroup`,
`setsid`, `fileActions`, `signalMask`, `signalDefault`, or `searchPath` returns `-EINVAL`.

Both `runtime_proc.spawn` and `runtime_proc.exec` accept `exactDescriptors: true` with `fds`
omitted or `[]` (combining `exactDescriptors: true` with non-empty `fds` returns `-EINVAL`).
Under `exactDescriptors: true`, the runtime snapshots every live descriptor, preserves exact
numbers for non-`FD_CLOEXEC` descriptors, drops `FD_CLOEXEC` descriptors, suppresses default
stdio and root preopen synthesis, preserves the caller's live kernel working directory by
reference (whether or not `fileActions` change it, and even when no VFS descriptors are
inherited), and compacts surviving implicit preopens into the lowest free slot `>= 3` in
ascending fd order while keeping their names and attenuated rights. Relative executable
lookups, relative or empty `searchPath` entries, and relative `#!` interpreters resolve
against that retained kernel working directory; when the retained directory has no resolvable
pathname (for example, it was unlinked), relative lookups and relative `#!` interpreters fail
with `ENOENT` and relative or empty `searchPath` entries are skipped rather than falling back
to `request.cwd` or launch metadata, while absolute executables and absolute interpreters still
succeed. Explicit-fd `exec` (`exactDescriptors` omitted or `false`) clears exact-table mode and
applies its explicit `cwd` and descriptor bindings.

Other threads may close, replace or open descriptors while an exact `exec` runs. The kernel copies the
table in one step, as Linux does, and the new program gets what each number held at that moment. A
number that another thread closed is left out. A number that it replaced brings the new file with its
own `FD_CLOEXEC` flag, never a mix of the two. An `exec` that fails changes nothing in the caller's
own table.

`runtime_proc.spawn` also accepts:

- `fileActions` (requires `exactDescriptors: true`): ordered `posix_spawn` actions (`open` with
  wasi-libc POSIX `O_*` flags and optional `mode`, `close`, `dup2` clearing `FD_CLOEXEC` even when
  `oldFd === newFd`, `chdir`, `fchdir`, and `closefrom`). Actions run on a reversible staged
  successor context; any failure leaves the
  parent's working directory, descriptors, and advisory locks untouched. At each `open`, `chdir`,
  and `fchdir` action in action order, the staged table must still hold a live root (`/`) preopen
  pointing at the filesystem root (closing it in an earlier action revokes subsequent path actions
  with `-ENOTCAPABLE`), and its attenuated WASI rights (`PATH_OPEN`, `PATH_CREATE_FILE`,
  `PATH_FILESTAT_SET_SIZE`/`FD_FILESTAT_SET_SIZE`, `PATH_FILESTAT_GET`, and inheriting read/write
  access) are enforced; descriptors opened by an `open` action have both `rightsBase` and
  `rightsInheriting` capped by the authorizing root's `rightsInheriting`. Staged `open` actions
  resolve through the same ordinary guest open namespace as `path_open` (`/dev/null`,
  `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/N`, `/proc/self/fd/N`, and the synthetic
  `/etc` files) against the staged descriptor table and root rights cap, and answer as
  `path_open` does: `O_CREAT` on a descriptor name opens it, `O_EXCL` finds it (`-EEXIST`), and
  `O_CREAT` of a name ending in `/` is `-EISDIR` once its parents resolve. Empty pathnames
  in `open` or `chdir` fail with `-ENOENT` at action execution time. Leaving a named preopen
  behind an empty slot `>= 3` returns `-EINVAL`.
  A FIFO open uses the same partner and nonblocking rules as `path_open`. Later actions wait
  for it to finish. A failed spawn leaves earlier filesystem changes such as newly created
  files in place. Once the owner claims the spawn, handled signals and job stops wait until
  it settles. Retiring the caller cancels the pending spawn without repeating any actions.
- `searchPath`: optional colon-delimited `PATH` string (rejected on `exec` and rejected with
  `-EINVAL` when `executable` contains `/`) instructing executable admission to resolve a bare
  `executable` name against `searchPath` at the child's final retained working directory after
  file actions complete, preserving `EACCES` over `ENOENT`/`ENOTDIR`.
- `signalMask` and `signalDefault`: unsigned 64-bit decimal strings encoding POSIX signal sets
  (`bit signal - 1`). A new process leader's mask is chosen once, in this order, with or
  without `exactDescriptors`:
  1. An explicit `signalMask` wins, including `"0"`.
  2. Otherwise a [shared secondary](#signal-mask) of a process row passes its own mask.
  3. Otherwise a main image passes the process mask.
  4. Otherwise an own-memory member, or a shared secondary that a member created, passes its
     logical leader's mask while the leader's row is retained, and an empty mask if
     collection wins first.

  `SIGKILL` and `SIGSTOP` are never blocked. Dispositions follow their own rules, whichever
  mask is chosen: with `exactDescriptors: true`, `SIG_IGN` dispositions are inherited unless
  named in `signalDefault`, `HANDLE` always resets to `DEFAULT`, and `SIGKILL`/`SIGSTOP` remain
  `DEFAULT`. An own-memory member's child takes them from the leader while its row is
  retained, and starts with default dispositions if collection wins first. Without
  `exactDescriptors`, the child starts with default dispositions.

Any WASI thread may call `exec`. Success never returns to the caller. The new
image keeps the same PID, parent, job, children, waiters and cancellation
authority. The parent observes one result for the whole process.

The runtime resolves the executable, checks explicit descriptor actions and reserves
the new filesystem context before it stops any thread. For an eligible single-threaded
private-memory process targeting a built-in Preview 1 private-memory program whose
declared initial memory fits within 16 MiB (256 Wasm pages) and whose cumulative
Worker mapped memory stays within the reuse limit, the launcher reserves the new
image's page budget and attach headroom up front and reuses the calling Worker in
place after the old image unwinds cleanly. In that path, path, permission, format,
explicit descriptor, page-budget (`-ENOMEM`) and signal-withdrawal checks stay
before the commit, while a native engine allocation refusal happens when the reused
Worker instantiates the new image and ends the launched process with exit status 126
and a host diagnostic.

For every other built-in Preview 1 `exec` (shared memory, multi-threaded callers,
larger or undeclared private initial memory, reused Workers at their mapped-memory
limit, or custom launchers), the launcher also gets the new image's memory before
commit. A shared memory is made by the page. A private one is made in the new
program's Worker, which starts before the commit and receives only the compiled
module. The new program runs no code until the old one has stopped. A program with a
Wasm start section is the exception: its memory is tried at this point, then given
back and made again when the program starts.

Both images count against the page budget, and both hold their memory or retained
Worker charges, until the old Workers stop physically. Near the limit, `exec` can
return `-ENOMEM` even if the new program would fit on its own. The old program, with
all its threads, can keep running and try again. When a fresh preloaded Worker is
started, `exec` returns `-EIO` if that Worker fails to start or does not answer
within 60 seconds.

A child of the [Phase 1 interface](#fork-phase-1) is the exception. It has no process of
its own to go back to, so its program starts as a spawned one does. Without memory the
child ends as a failed start with `ENOMEM`, and its `exec` does not return.

#### Signals during a download

A program's file may still have to be downloaded (`filesystem.registerLazyPaths`), and `exec` then waits for it.
On Linux the file is on a disk, and only a fatal signal ends a wait for a disk. A download can take
far longer, so the user must be able to stop it. The same goes for a name that a loader brings. All calls follow one
rule while the page brings a file or a name: `exec`, `exec_access` and `spawn`, `open`, `stat`, `access`, `readlink`,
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

No other signal makes the call fail, with or without `SA_RESTART`. A shell's `SIGCHLD` handler, for
example, usually has no `SA_RESTART`, and `job & exec grep foo` must not fail because the job ended.
The same goes for a repeating `SIGALRM`, and for a program that opens a file while its child ends.

Before a handler runs, the runtime rolls the `exec` back, so a handler may change descriptors, leave
by `longjmp`, exit, or call `exec` itself. Each `exec` call holds on to its own download, so one
that a handler calls never ends the download of the call it interrupted. If both want the same file, they wait for one download, which stops only when both have let
go. The call lets go of it when it returns, when a handler jumps out of it or exits, and when another
program replaces the process. When signals keep coming, each one lets the `exec` run longer before its handler, up to a second, so a fast timer cannot
keep the `exec` from going ahead. In the main thread the four signals above never wait. Another thread sees only its lowest pending
signal, so there one of the four can wait for the handler of a lower one, up to the same second. A job stop does
the same, and the `exec` goes on after `SIGCONT`. After `-EINTR` the program is as it was before the
call, and the download stops unless something else waits for it.

The same rules hold while the new program's Worker gets its memory. The Worker belongs to the `exec`
call, as the download does: it goes on while a handler runs, and the call takes it over when it goes
on, unless the file has changed. So the new program's memory stays in use during the handler.

This ends once the program has its memory and the owner is about to commit. From then on only a fatal
signal ends the wait.

A Phase 1 `fork()` child is not a process of its own until its `exec` commits, so no signal can reach
it during the wait, and its parent's signals wait too, as with `vfork`.

#### The commit

The process owner commits to one caller and closes thread admission. The runtime stops the
other threads and waits for their in-flight filesystem operations to commit or
cancel. Exact exec takes its descriptor table and working directory from the
kernel at that point. For example, a sibling's committed `dup2` during lookup
appears in the new image, as does a terminal, `/dev/null` or synthetic `/etc`
file a sibling opened without `O_CLOEXEC`. The caller stays inside `exec` until its Worker stops.
The new program starts with one main thread, even when another thread called
`exec`.

Once the owner commits, another thread cannot end the process by exiting. If it
calls `proc_exit`, returns from `main` or traps, or if its Worker fails, only that
thread ends, and the new program still starts. Linux does the same. A signal that
terminates the process still wins over the `exec`.

From then on the owner refuses the requests of the other threads. A call that would
return an error ends its thread instead. That includes a `thread-spawn` that loses
admission or was still waiting for room, which would otherwise return `-EAGAIN`.
[Leaving a guest](#leaving-a-guest) describes how the thread ends.

A process created with `processKind: "thread"` has its own memory. Such a
member, or a leader with another such member, gets `-ENOTSUP` before commit.
Published reservations and pending adapter acquisitions count until rollback
or physical cleanup finishes. An unconsumed result alone does not block exec.
A member whose row was published before admission closed but whose final
admission check lost the race gets `-ESRCH`. Unrelated spawn intents do not
block an ordinary process.

Invalid guest spans return `-EFAULT`. Unsupported socket bindings, roots and
executors without an owned Worker return `-ENOTSUP`. A service without exec
returns `-ENOSYS`. A missing common wake or revocation registration returns
`-ENOTSUP`. Validation, descriptor reservation, lookup and compilation failures
return negative WASI errno with the caller's threads and locks intact. Each
attempt clears the previous diagnostic. Read `spawn_error(0, ...)` for details.

A failure after the commit ends the process, unless another terminal result already
won. Its status depends on how far the `exec` got:

- **Before the new Worker launches, `SIGKILL`.** The caller's Worker failed, an old
  Worker did not stop or could not release its resources, an operation did not settle,
  or the new program could not be acquired. A custom launcher can still refuse
  resources at this stage.
- **Once it launched, exit status 126** and a host diagnostic. Adapter setup or guest
  instantiation failed.

A signal that ends the process at any point of an `exec` keeps its own status, as on Linux. Both
images' descriptors, locks and lanes are then released with the process.

The old main thread can no longer take catchable signals after commit.
Signals can still arrive. Once all old Workers have stopped, the owner resets
caught dispositions to default and preserves ignored dispositions, the signal
mask and blocked pending deliveries. An unblocked pending signal now takes its
default action, which can prevent launch. Exec deletes POSIX timers and keeps
`ITIMER_REAL`. Only the new main thread can take a pending delivery.

A caller in a [memory group](memory-groups.md) can replace itself only with a
fully resolved target registered through `Runtime.registerHostAdapter`.
The current non-root Worker must be the group's sole launched member. Reserved or retained members and unresolved same-directory
spawn or adapter acquisitions cause precommit `-ENOTSUP`. The owner orders this check
against concurrent spawn intents and closes the group to later joins in one synchronous
transition, after target lookup and before signal reset. It never cancels an earlier join
or waits for a child to finish to make the caller eligible. Unlike Linux, Waffle can refuse
such a replacement for the entire time an unrelated sibling in the same root waits for a
FIFO in a spawn action. Other roots can still replace their images.

The host target retains the exact program and launcher registration through lookup and
source stop. Guest JSON, environment, module contents, paths and adapter names supply no
host classification. The target cannot acquire its own guest Worker, group or typed-thread
image through the process service. It can spawn ordinary child processes. The original
group remains charged until source filesystem and controller fences, native termination,
controller stop and adapter cleanup all succeed. Any failed stop retains the old member
and its memory charge. This transition does not cancel descendants or change PID-only KILL.

### Descriptors and preopens across exec

Aliases retain one shared open description, file offset, and file status flags.
Pipes retain an independent same-PID lifetime for the successor, so rollback cannot
close the caller and successful replacement introduces no EOF gap. Every unlisted
descriptor closes. The successor also removes unlisted bootstrap stdio and preopens;
it does not recreate filesystem authority that the request omitted.

An explicitly listed preopen retains the source binding's name, rights, and live
filesystem capability. Preopen metadata belongs to each binding: listing a preopen
and its ordinary duplicate preserves discovery metadata only on the preopen binding.
This preservation is specific to exec; ordinary spawn keeps its existing behavior.

`inherited_fd` excludes preopens. A shell must discover or cache its live root
preopen separately and include it explicitly in the exec request. Use its original
live descriptor as `parent`. Choose the lowest free `child` descriptor at or above
3 among the final non-preopen bindings, so a hole cannot stop libc's preopen scan.
Waffle transfers the original name and reduced rights automatically; a JSON request
cannot supply or widen that metadata. Do not substitute a newly opened root.

For the default single-root bootstrap, the root is initially within fd 3 through
`3 + original inherited binding count`, including an occupied fd 3. A caller can
cache it with `fd_prestat_get` and `fd_prestat_dir_name` before its own opens and
closes create holes. The successor's `fd_prestat_get` and ordinary `path_open`
then use the explicitly retained capability. Omitting it leaves no root preopen.

## Transport contracts

Filesystem and process transports use shared-memory completion and readiness words plus message-port control. Descriptor bindings retain independent capability pins while duplicate bindings may share an open-file cursor. Termination selects one atomic outcome; cleanup acknowledgement and filesystem quiescence are separate facts.

### Descriptor and preopen placement

When a worker receives inherited descriptor bindings, every binding target is validated and reserved before the WASI descriptor table is initialized. Preopens are then placed at the lowest free descriptor at or above fd 3, skipping all reserved targets. This keeps ordinary guests at fd 3 while preserving every inherited binding's exact descriptor number, including sparse high targets.

Only descriptors created with preopen metadata are reported by `fd_prestat_get`; an inherited stream or other non-preopen descriptor returns `BADF`. The root preopen, its rights and metadata, and its filesystem retain/release ownership move together when fd 3 is reserved. Binding installation happens after this placement and before WebAssembly instantiation, so a module start section observes the final descriptor layout. A spawn's kernel clones can sit at the parent's numbers until their bindings move them, which frees those numbers, so binding installation ends by moving each placed preopen down to the lowest free descriptor at or above fd 3. A preopen a binding installs keeps its number.

### Typed wait results

Child waits use canonical `runtime_proc.waitid`, while job waits use `runtime_proc.wait_job`:

```text
runtime_proc.waitid(idtype: i32, id: i32, options: i32, out: i32) -> i32

WaitIdResult (20 bytes, or 32 with WUSAGE, little-endian)
offset  0: i32 si_pid     child logical PID, or 0 when WNOHANG finds no ready child
offset  4: i32 si_code    CLD_EXITED (1), CLD_KILLED (2), CLD_STOPPED (5), CLD_CONTINUED (6), or 0
offset  8: i32 si_status  exit code (0..255), signal number, or 127/126 for START_FAILED
offset 12: i32 si_uid     child real UID, or 0 when si_pid == 0
offset 16: i32 si_signo   SIGCHLD (17), or 0 when si_pid == 0
offset 24: u64 cpu_time   with WUSAGE, nanoseconds used by the child and the children it waited for

runtime_proc.wait_job(job: i32, flags: i32, out: i32) -> i32

WaitResult (8 bytes, little-endian)
offset 0: u32 kind   0 = EXITED, 1 = SIGNALED, 2 = START_FAILED, 3 = STOPPED, 4 = CONTINUED
offset 4: i32 value  exit code, signal number, positive WASI errno, stop signal, or 0
```

`waitid` selects direct child processes by `idtype`: `P_ALL` (`0`, ignores `id`), `P_PID` (`1`,
positive `id`), or `P_PGID` (`2`, `id == 0` selects caller's live process group). `options`
requires at least one event bit from `WEXITED` (`4`), `WSTOPPED`/`WUNTRACED` (`2`), or
`WCONTINUED` (`8`), and optionally `WNOHANG` (`1`), `WNOWAIT` (`0x01000000`) and `WUSAGE`
(`0x02000000`); any unknown bit or empty event mask returns `-EINVAL` (`-28`). `WUSAGE` is
Waffle's own. It extends the result to 32 bytes with the child's [CPU time](#cpu-time), also for a
child that stopped or continued. `waitid` validates the whole result's span before scanning or
consuming. When `WNOHANG` matches live children with no ready event, `waitid` writes a zeroed result
and returns `0` (never `-EAGAIN`). Blocking `waitid` parks under `RestartClass.SYS` (`SA_RESTART`
retries, non-`SA_RESTART` returns `-EINTR`). `WNOWAIT` performs a generation-checked non-consuming
peek. If no matching child exists (including after all matching children auto-reap under `SIG_IGN`
or `SA_NOCLDWAIT`), `waitid` returns `-ECHILD` (`-12`). `wait_job` continues to write the 8-byte
`WaitResult` preserving typed `START_FAILED` (`kind = 2`, positive WASI errno) and returning
`-EAGAIN` (`-6`) on non-blocking pending waits. Actual program exits 126 and 127 remain
`{kind: 0, value: 126/127}` in `WaitResult`. Only the [older startup protocol](#older-startup-protocol)
uses `start_status` to distinguish startup failures from real exits 126 and 127.

Host/browser `ProcessExit` keeps a named `error`, Linux-style `code`, and
`status: null` for startup failures. The shared atomic startup tag remains 3;
it is separate from guest WaitResult kind 2. These are the ten produced errors:

| Error      | Host code | Guest WASI value | Cause                                                                                                                                                                                                                                                   |
| ---------- | --------: | ---------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ENOENT     |         2 |               44 | Missing executable or missing path component                                                                                                                                                                                                            |
| EACCES     |        13 |                2 | Directory, non-regular node, non-executable regular file, file on a `noexec` mount, denied ancestor search, missing launchability, or command-root policy refusal (script, host command, host adapter, non-Wasm file, or disallowed cooperative module) |
| ENOTDIR    |        20 |               54 | A file used as a directory, including a trailing slash on a file                                                                                                                                                                                        |
| ELOOP      |        40 |               32 | Symlink loop, bounded interpreter-script recursion, or an interpreter cycle                                                                                                                                                                             |
| ENOEXEC    |         8 |               45 | Executable regular file without a supported image/shebang on guest exec/spawn, invalid/unsupported Wasm at rewrite/compile, or absent/noncallable `_start` or non-memory `memory` export                                                                |
| ENOMEM     |        12 |               48 | Allocation failure during loading or host/Worker setup                                                                                                                                                                                                  |
| EAGAIN     |        11 |                6 | Process/setup resource capacity exhausted after reservation                                                                                                                                                                                             |
| EIO        |         5 |               29 | Other loader or host setup failure                                                                                                                                                                                                                      |
| ETXTBSY    |        26 |               74 | Somebody wrote to the program's file while it was read                                                                                                                                                                                                  |
| EADDRINUSE |        98 |                3 | Something that the start needs has the port already                                                                                                                                                                                                     |

A start opens the file that the program's name leads to, once. Permissions, the interpreter line and
the program itself all come from that open file, so what somebody does to a link or a name
meanwhile doesn't change what starts. Linux refuses to start a file that is open for writing. Here
only a write during the read counts, and that start fails with ETXTBSY. When another Worker reads
the file, as for a program with threads, the old program has ended before that, and the process ends
with SIGKILL. Once the whole file is read, a later write or removal doesn't change what runs.

Executing a directory or non-regular file uses EACCES, not EISDIR. Symlink loops during executable
lookup map to ELOOP. Loader, network, digest and arbitrary adapter exceptions are not evidence of an
invalid executable and do not become ENOEXEC. RangeError allocation failures map to ENOMEM.
Filesystem connection, Worker construction, postMessage and early Worker error failures use EIO
unless they carry a known allocation/capacity cause.

Spawn reserves synchronously and returns its PID before asynchronous executable
admission and Worker creation. Before that return, capacity failures return
`-EAGAIN` (`-6`), allocation failures return `-ENOMEM` (`-48`), and invalid requests
return `-EINVAL` (`-28`); there is no collectable child/job for a rolled-back
reservation. Explicit BADF, SRCH and CHILD authority errors stay distinct.
Filesystem capacity errors are normalized only at spawn, not other ABI calls.
After the PID return, setup failures are collected as START_FAILED with the honest
errno above; they cannot retroactively change the spawn call's return value.
The process owner serves every spawn. An embedder that builds a `ProcessABI` over its own
service supplies the owner either as `ProcessService.requestSpawn` or as the `requestSpawn`
option on `ProcessABIOptions`, which takes precedence. With neither, `spawn` returns `-ENOSYS`
(`-52`) before it reads the request.

The initial Worker request carries the authoritative outcome before any dynamic
process import. The instantiate phase and executor ready hook run only after
validating callable `_start` and exported WebAssembly memory. A later exit notice
or numeric completion cannot replace the atomic typed startup outcome. Errors
after execution starts remain ordinary execution failures.

The public `@waffle-os/runtime/adapter/host` entry exports `startFailure(error)` to normalize host setup
errors into the same typed result. Consumers must not duplicate that errno mapping.

### Spawn error details

```text
runtime_proc.spawn_error(pid: i32, buf: u32, capacity: u32) -> i32
```

This nonblocking, non-consuming query returns the UTF-8 byte count of copied diagnostic
text, without a NUL terminator. PID `0` reads this caller's latest synchronous `spawn`
failure. Every `spawn` attempt clears that value first; a successful reservation leaves
it empty. A failed `exec` writes it too, and other imports do not. A signal handler that spawns or
fails to exec leaves the interrupted code's value in place when it returns. A positive PID reads a retained direct
child's startup diagnostic, with the same child authorization as `start_status`.
Read it before consuming `wait` or `wait_job`. Collection discards the diagnostic along
with the process row; it never retains a process or job just for error reporting.

The text includes error names, messages, scalar code/errno fields, up to eight nested
causes, and a bounded original stack. Unknown thrown values, circular causes and throwing
accessors remain diagnosable. Fields and total output are truncated; the final text is at
most 4,096 UTF-8 bytes and ends on a complete code point. It is diagnostic text, not a
machine-readable error schema. Errno remains the authoritative result of `spawn`,
`start_status` and `wait`; this query changes none of their values or lifecycle rules.

A zero capacity or short buffer writes nothing and returns the required count. A sufficient
buffer receives all bytes. The entire supplied span is validated even for an empty result;
an invalid span returns `-EFAULT` (`-21`). Invalid PID or non-i32 JavaScript arguments return
`-EINVAL` (`-28`). A live child without a startup failure returns zero. A producer that has
selected startup failure but has not finished copying its text returns `-EAGAIN` (`-6`);
cooperatively yield and query again without re-subscribing to an already-ready startup
notification. If the producer cannot copy its diagnostic, it publishes an empty completed
result instead; the original startup errno remains available. Unauthorized or collected children
return `-ECHILD` (`-12`). A dead, disposed, collected or foreign caller returns `-ESRCH`
(`-71`). A custom process service without the diagnostic query returns `-ENOSYS` (`-52`)
for positive PIDs. No output is written on an error. Caller-local details become inaccessible
when the caller exits or its service is disposed.

Standalone outcomes created with `outcomeWord()` keep their diagnostic storage in the same
shared buffer as the terminal word. Raw-buffer reservations use that complete factory-created
buffer, so separate views and structured clones observe the same publication. An isolated
eight-byte buffer is not a complete standalone outcome.

A browser worker may select START_FAILED before its ordered error message reaches
the broker. Startup queries can observe that result immediately, but consuming waits
and inherited-descriptor release remain gated on the final error acknowledgement (or
an observed worker failure). The supervisor handles the selected startup failure once,
regardless of which producer selected the result; a competing exit or signal emits none.
The generic worker does not also emit this startup diagnostic.

Every launched image is a child its process owner admitted, so a parent always consumes its
START_FAILED. The typed outcome and the optional `spawn_error` query let that parent inspect the
failure. Waffle's generic startup fallback writes zero bytes to the child's stdio, pipes or
terminal, including failures during registry resolution, lazy loading, invalid Wasm, missing
`_start` and adapter entry. The full error and stack are reported once through the broker's
host-side diagnostic channel (`onError`, or `console.error` by default), the same channel used for
worker cleanup errors. A registered controller's `startFailed(error, active)` hook still runs
unchanged; adapters own any output from that hook. The parent owns its user-facing diagnostic and
may print a shell error or emit a spawn error. This policy applies to every generation, including
grandchildren and retained orphan spawns. There is no configuration switch.
The page releases the child's inherited descriptors, stderr included, only after the error
acknowledgement. The child's Worker may close its own copy of a pipe earlier, so a reader can see
EOF before the acknowledgement, but it never receives bytes from Waffle.

A controller's `startFailed` hook may return a promise. The supervisor keeps finishing ownership
and the child's descriptors until it settles or disposal cancels it. The hook receives an
`active()` predicate and must stop writing when it becomes false. A rejected promise or a thrown
error is reported to the host error sink. Disposal reports ECANCELED and releases ownership even
if the hook never settles; late settlement cannot repeat cleanup or change the result, and the
selected child outcome is never replaced.

A shell maps START_FAILED ENOENT (WASI 44) to status 127, other startup errors to
126, signals to 128 + signal, and actual exit codes unchanged. A Node/Bun-style
guest instead emits a spawn error for START_FAILED (with the named errno and null
exit status); real exits 126/127 use its ordinary exit-event path. Neither policy
requires a Bun-specific Waffle import.

## Observing child startup

```text
runtime_proc.start_status(pid: i32) -> i32
runtime_proc.release_start_status(pid: i32) -> i32
```

Libc's `posix_spawn` passes a [36-byte record](#start-records) to `spawn` and gets the PID
or error directly. Older versions of libc send `"observeStart": true` in JSON. The current
kernel ignores that field and returns zero for both imports above.

### Older startup protocol

A reserved PID alone does not prove successful startup. When a JSON `spawn` request sets
`"observeStart": true`, ProcessOwner
reserves an admission-bounded receipt slot (up to 4,096 concurrent unreleased entries per parent,
returning `-EAGAIN` when full) that retains the settled `0` or `-ECANCELED` startup receipt even
if the child exits and auto-reaps under `SIG_IGN` or `SA_NOCLDWAIT` before the caller observes it.
Callers release the slot with `runtime_proc.release_start_status(pid)` once startup is observed;
ProcessOwner clears all remaining slots on parent exit or `exec`, and never recreates a released
entry on later auto-reap. `START_FAILED` children are never auto-reaped and never generate `SIGCHLD`.

| Return               | Meaning                                                 |
| -------------------- | ------------------------------------------------------- |
| `-EAGAIN` (`-6`)     | Admission, instantiation or setup is still pending      |
| `0`                  | Executable entry was committed successfully             |
| Positive WASI errno  | START_FAILED, using the seven values in the table above |
| `-ECANCELED` (`-11`) | Exit or a signal won before executable entry            |
| `-ECHILD` (`-12`)    | Unknown PID, not a direct child, or already collected   |

Success stays observable through immediate exit, later signals and cleanup, until
collection. Startup errors are likewise repeatedly observable without consuming a
wait result. Cancellation preserves the actual exit/signal for ordinary `wait`;
it does not replace it with a startup error. Startup observation does not wait for
descriptor release or the host filesystem quiescence fence.

Poll subscription **kind 6, CHILD_START**, uses the child PID as `id` and the existing
16-byte subscription/event layouts. It becomes readable whenever `start_status`
is no longer `-EAGAIN`. CHILD_START is **level-triggered and stays readable until
collection**; callers remove the subscription after its first event. An invalid or
collected child reports the same authority error as a child wait. Neither polling
nor querying collects a startup or terminal result. Hosts publish the atomic state
before incrementing the common wake sequence, so publication racing a poll scan or
its wait cannot be lost.

Poll subscription **kind 8, CHILD_STOPPED**, and **kind 9, CHILD_CONTINUED**, use the child PID
as `id` and become readable (non-consuming, level-triggered) while the child has an unconsumed
completed stop event or unconsumed continue event respectively, matching `waitid(..., WSTOPPED)`
and `waitid(..., WCONTINUED)`. Neither kind consumes the event; `waitid` consumes it.

Host adapters that compose a blocking wait can call
`ProcessABI.registerPoll(subscriptions)` with readonly `{ kind, id }` pairs. It
returns `{ wake, covered, dispose }`: `wake` is the process common word when one
exists, `covered` is conservative and remains false for any source without an
accepted common-wake route, and `dispose()` releases registrations in reverse order
exactly once. Invalid kinds or IDs are rejected at this boundary. A registration
failure unwinds earlier registrations before rethrowing. This wrapper does not alter
`poll` readiness, publication, CHILD_START handling or the existing 10 ms fallback
for uncovered sources.

### Zero-time read observation

`runtime_proc.poll` with timeout 0 scans once without waiting. Kind 0 observes
regular files as ready, including write-only files and files with pending I/O or
a contended shared offset. The observation neither acquires that offset nor
starts filesystem I/O. The actual read still enforces descriptor rights and may
return `EAGAIN`. Positive and indefinite polls retain their I/O-completion wait.
Null is ready. A pipe reader is ready with data or no writers; a pipe writer is
read-ready only when no readers remain. A pending signal returns zero events
without consuming the signal or input.

### Host executable-entry boundary

The browser bootstrap validates module exports (`_start` and exported memory for
non-group modules) before instantiation, constructs `WebAssembly.Instance`, runs
`executor.instantiated`, and initializes Waffle's WASI memory views. It
atomically commits entry immediately before the first guest Wasm instruction
runs. This happens at the start of a rewritten Wasm start section, before the first linked
core stage or reservation allocator call, or directly before `_start` when no
earlier guest code runs. No fallible host setup occurs between commitment and
guest entry. An active job-stop signal parks the process there. A trap or
invalid allocator result after entry commitment is a post-start execution
failure rather than `start-failed`. A Wasm start section that calls `proc_exit`
before `_start` retains its real exit code.

Custom supervisor executors call `ProcessContext.started()` at this boundary;
worker clients call `WorkerProcessClient.started()`. Both publish readiness after
committing the shared outcome bit. Hosts with no callback inside their entry API
commit at the last fallible point before entry: validate `_start` and memory and
finish host setup, then commit immediately before the entry call. For Node's WASI,
this means immediately before `wasi.start(instance)`; its internal memory setup has
already had its only failure condition (a missing memory export) checked.

A broker-launched Worker claims its bootstrap automatically. Every runtime-owned capability
record the bootstrap carries holds one claim word for that Worker image: the process
transport, the filesystem connection and the filesystem identity nested in the transport,
the pipe registry handle, inherited pipe, TTY, and synthetic `/etc` file tokens, and the
serialized outcome and its tagged diagnostic. The broker publishes user
spawn metadata unchanged. The first use of a capability claims the Worker image. This includes
constructing `WorkerProcessClient`,
`workerProcessPipeRegistry`, `installWorkerBindings`, the filesystem client or a
`FilesystemSection`, importing a descriptor with the filesystem identity or a synthetic
`/etc` file token, attaching the pipe registry or a pipe or TTY endpoint (including
importing an inherited token), or reviving the diagnostic or outcome (and so `started()` or
`markStarted()`). A sibling identity derived from a claimed identity carries its claim.
Custom workers need no extra call. Before the broker releases the peer of a port the
bootstrap carried, it retires an unclaimed image and terminates its Worker, because Firefox
never finishes terminating a Worker that handles a port whose peer already closed. Once
retired, those calls throw `SRCH` (the filesystem client and `FilesystemSection` throw
errno 11), so the Worker can begin no process, terminal, pipe or filesystem section. A
claimed image keeps the fenced stop.

The entry bit shares the terminal outcome's atomic word. Entry and a
pre-entry signal or startup failure arbitrate through that same CAS. A false
`started()`/`markStarted()` result means a terminal result prevented entry: the
host must not execute guest code. When a result was selected just before entry
committed, entry withdraws: one CAS publishes that result and clears the entry
bit, so the start status goes from started to the result and never reads
pending again. If the selecting claimant publishes first, its result keeps the
entry bit and reads as one that followed entry; start status still never reads
pending again. A selected exit code too wide for the selection keeps the entry
bit, since it is never a startup failure. Entry commitment is not a promise that the
first guest instruction beats a racing kill. A later host failure cannot become
START_FAILED after successful entry. `readOutcome` still returns no outcome for a
started-but-running process, and terminal claiming still chooses exactly one
immutable winner. Recycled record validity applies equally before and after entry.

`WorkerExecutor.instantiated` may return a promise. Bootstrap awaits it
inside the startup cleanup boundary before calling `wasi.launch`; a rejection,
`finish()` during arming, filesystem revocation or a terminal outcome observed
after arming prevents guest entry. The execution context exposes the already-created
`ProcessABI` as optional `process`, and the same context object is passed to
`run`; no second process ABI is created.

A Node-style caller can therefore emit `spawn` once it observes zero, or `error`
without `spawn` for startup failure, without waiting for output or exit (which
could deadlock a child waiting for stdin from the `spawn` handler).

## Jobs and signals

`runtime_proc.job_of(0)` returns the calling process's current job, using the
host-bound caller pid rather than a guest-provided identity. A positive pid queries
that process's job. Spawn selectors are unchanged: `0` creates a new foreground
job, `-1` creates a new background job, and a positive id joins that job. A Bun-like
guest obtains `job_of(0)` and explicitly joins it for ordinary children; a detached
child can select `0` to create an independently controlled job.

The owner and its controlling ancestors can wait for a whole job. The leader's
outcome survives individual child reap, and `wait_job` waits for every accepted
member's filesystem/descriptor safety fence before collecting the job, including
inherited descendants whose parent already exited. Job collection removes its
completed member records, including
orphaned grandchildren; individual child reaping does not discard the job outcome.

Signal numbers use Linux numbering: `1..31` and `34..64`; `32` and `33` are invalid.
Stop signals `19..22` (`SIGSTOP`, `SIGTSTP`, `SIGTTIN`, `SIGTTOU`) and `SIGCONT` (`18`) are
supported across process-owner logical processes. All `runtime_proc` errors, including `signal`
registration, use negative WASI errno: `-28` (`EINVAL`) for invalid numbers/dispositions (including
setting `SIGKILL` or `SIGSTOP` to ignore/handle) and `-58` (`ENOTSUP`) when a stop action cannot
be performed on an ownerless process or a hidden Phase 1 fork child: from `default_signal`, from a
fork child's own `SIGSTOP`, or from a `signal` or `signal_mask` call that makes a pending stop
signal due.
An executor without a signal adapter returns `-52` (`ENOSYS`), not a Linux errno.
`signal(0,0)` dequeues a handled signal; `signal(0,4)` checks fatal state without
consuming a delivery. Modes `0`, `1`, `2`, `3` select default, ignore, handler and
self-raise respectively. Mode `5` returns the current disposition (`0`, `1` or `2`) without
changing it, so a new image reads what it inherited across exec. `SIGKILL` and `SIGSTOP` cannot
be ignored or handled.

A `processKind: "thread"` member has its own memory and cannot share the leader's libc handler
table. Disposition writes through modes `0..2` fail with `-28` (`EINVAL`). Mode `5` reads the
leader's current class and reports `SIG_IGN` for an ignored signal and `SIG_DFL` otherwise,
including when the leader is gone. A catchable signal sent to the member's execution handle or
raised by the member is discarded. It never runs on the leader. The member can still be stopped
by `SIGSTOP` and killed by `SIGKILL`. A group continue resumes all stopped members.

A [shared-memory thread](#threaded-program-imports) can install a handler. In the threaded
sysroot, libc holds the action lock across claim, action copy, mask setup and any
`SA_RESETHAND` reset. It releases the lock before calling the handler. Installs and rollback
use the same lock.

### Logical process stop and continue

Job-control stop and continue state is owned per logical process by the process owner
and coordinated with live execution rows via each row's shared `Int32`
`jobStop` control word, a stop acknowledgement word for each image, and a root-level doorbell
word. An image the owner launched acknowledges in its own park lane, so every thread of a process
answers for itself; a page-held command or embedder channel, which has no park lane, acknowledges
in the row's `jobStopAck`.

- `SIGSTOP` (19) cannot be caught, ignored, or blocked; it always requests a logical stop.
- `SIGTSTP` (20), `SIGTTIN` (21), and `SIGTTOU` (22) respect disposition and mask: ignored signals
  are discarded, caught signals set their pending bit for handler dispatch, blocked signals stay
  pending until unblocked or restored to default, and unblocked default signals request a logical
  stop.
- When a logical stop is requested, the owner writes a monotonically increasing odd token into
  `jobStop` for every live execution row of the logical process and wakes blocked workers (WASI
  `poll`/`sleep`, pipes, TTYs, shared-memory futex waits, and interrupt-rewritten Wasm loops,
  including pre-entry start sections and linked allocators). Each live member parks on `jobStop`
  while holding no kernel/VFS/pipe/TTY locks, acknowledges the token in its acknowledgement word,
  and rings the owner doorbell once. Only once every live member has parked (or physically
  stopped) does the owner mark the logical stop complete, publish the unconsumed `STOPPED` event
  to the parent's `waitid(..., WSTOPPED)` / `CHILD_STOPPED` poll, and emit `SIGCHLD`
  (`CLD_STOPPED`) unless the parent set `SA_NOCLDSTOP`.
- `SIGCONT` (18) cancels any pending stop signals (`19..22`) and any in-progress or completed
  logical stop, advances `jobStop` to the next even token, wakes all parked workers, and publishes
  an unconsumed `CONTINUED` event if the process had completed a stop (while also delivering
  `SIGCONT` to a registered handler if caught and unblocked).
- During a logical stop, `SIGKILL` ends the process immediately. Other fatal defaults stay pending,
  including signals sent to the process group and timer expiries. The owner applies pending
  defaults before releasing the parked workers on `SIGCONT`. A signal every thread blocks stays
  pending. Ignored signals are discarded at send unless blocked. A stop signal discards pending
  `SIGCONT`, and even a blocked or ignored `SIGCONT` resumes the process.
- A caught signal and a fatal default can both be pending at continue. On Linux, a handler
  selected first can run before termination if its `sa_mask` blocks the fatal signal. In
  Waffle only libc knows that mask. The process owner applies the fatal default before any
  handler can run.

`runtime_proc.kill(pid, 0)` and `runtime_proc.kill_job(job, 0)` perform the POSIX
null-signal probe on execution handles and job IDs: they validate the signal number
first, check target existence and caller permission, deliver nothing, and cause no
side effects (no pending-signal change, no wake, no revocation, no sealed-job
collection assistance, no access retirement, and no host signal message). Signal
validation runs before lookup and permission checks, so invalid signal numbers
fail with `-28` (`EINVAL`) regardless of target authority.
For signal `0`, an existing target in the caller's table or directory that the caller
may signal (itself or a descendant, or an owned job) returns `0`; an existing visible
target outside the caller's ancestry returns `-63` (`EPERM`); and a missing, invalid,
foreign-root, sealed, or already collected target returns `-71` (`ESRCH`). A zombie
process (exited but not yet collected) still exists in the process table until
collected, so probing it returns `0` when permitted or `-63` (`EPERM`) otherwise, and
`-71` (`ESRCH`) once collected. This matches Linux (`kill_pid_info` /
`group_send_sig_info`), FreeBSD (`kern_kill` via `pfind_any`), and gVisor (`TaskWithID`
retaining `TaskExitZombie` until reaped), and matches Waffle's process-table lifecycle
and non-zero signal handling.

`runtime_proc.sigqueue(pid: i32, sig: i32, value: i32) -> i32` sends `sig` with the caller's
`value` (`union sigval`, 4 bytes on wasm32) to one process. It takes the same permission check as
`kill`, so it is refused with `-63` (`EPERM`) exactly where `kill` is, and signal `0` is the same
existence and permission probe. `pid <= 0` returns `-71` (`ESRCH`) before the signal is checked,
as Linux `rt_sigqueueinfo` names no process groups. The process owner records the sender's
logical PID and uid itself; only the value comes from the caller. Where the target keeps the
signal pending (blocked, or handled), the owner queues the sender and value beside it and
delivers them as `SI_QUEUE` (`-1`) through `claim_signal`, `sigtimedwait` and `signalfd`. A
signal already pending on the process keeps its first delivery, so a second `sigqueue` of it
changes nothing: Waffle keeps one pending delivery per signal there, real-time signals (`34..64`)
included. One pending on a single thread (`thread_kill`) and a timer's expiry are separate
deliveries.
Every other outcome (a default action, an ignored signal, a job-control signal) is `kill`'s. The
owner drops a queued value when the signal is discarded (ignored, or consumed by a stop or
continue) and when the process exits; across `exec` the signal stays pending as an ordinary one,
without its value. A fork child before `exec` may only signal itself, as with `kill`, and does so
without a value.

`runtime_proc.probe_process(pid: i32) -> i32` performs the same read-only null-signal
probe by logical process PID `P` (the value returned by `process_id` and
`parent_process_id`) rather than execution handle `E`. It checks every live or
uncollected zombie execution record in the caller's table or directory whose logical
PID equals `pid`: it returns `0` if any matching member is the caller or a descendant
in its execution ancestry, `-63` (`EPERM`) if at least one matching member exists but
none is controlled by the caller, and `-71` (`ESRCH`) if no matching member exists, if
the caller has exited, or if `pid` is non-positive. Private thread execution handles
are not logical PIDs and therefore answer `-71` (`ESRCH`). `runtime_proc.signal(0, 1|2|3)`
and `runtime_proc.default_signal(0)` continue to return `-28` (`EINVAL`). Every
non-zero signal keeps its existing rules.

### Signal mask

Each thread has a signal mask, and the main image's mask is the process mask: it decides which
catchable signals the process takes.
`runtime_proc.signal_mask(how: i32, set: u32, old: u32) -> i32` changes the caller's mask like
`pthread_sigmask`: `how` is `0` (block), `1` (unblock) or `2` (set), optionally ORed
with `0x100` (`NO_DISPATCH`, used by libc's dispatch prelude to defer synchronous host dispatch
to the host's iterative drain loop). `set` and
`old` point at 64-bit little-endian sets where bit `n - 1` is signal `n`, and the previous
mask is stored at `old` when it is not `0`. A `set` of `0` only reads the mask, whatever
`how` is; otherwise an unknown `how` returns `-28` (`EINVAL`). Bits for invalid signal
numbers are ignored. `SIGKILL` and `SIGSTOP` can never be blocked, and asking for them is
not an error. Unless `NO_DISPATCH` is set or a Phase 1 fork landing is pending, a handled signal
that is due runs its handler via `__waffle_signal_dispatch` before the call returns, also when the
call only read the mask or was refused. `runtime_proc.signal_pending(set: u32) -> i32` stores the signals that are
blocked and pending. Both return `0` or a negative WASI errno. Only the main image changes
the process mask.

A shared secondary of a process row (a thread of a [threaded program](#threaded-program-imports)
whose process was not spawned with `processKind: "thread"`) has its own mask. The process owner
keeps it with the thread's image and drops it when the image retires. It starts as the mask of
the thread that called `thread-spawn` at that call: the process mask when the main image creates
the thread, or the creating thread's own mask when another such secondary does. After that only
the thread itself changes it, and no other thread's change reaches it. `signal_mask` reads and
changes it with the rules above: `SIGKILL` and `SIGSTOP` are never blocked, an unknown `how` with
a non-zero `set` returns `-28` (`EINVAL`), a `set` of `0` only reads, and `old` receives the
thread's previous mask. The owner serves these calls by checking that the thread's image is
current and its process alive, then reading or changing only the thread's mask. They never
close another process's caller-fatal job or wait for a fatal-signal acknowledgement, so another
process's pending cleanup cannot hold them up. Waffle's libc does not block signals
around `thread-spawn`, so a new thread starts with its creator's application mask, as on Linux. A
libc that blocks signals while it creates a thread must restore the saved mask in the new thread,
as musl does.

A secondary's mask decides when it takes the signals sent to it with
[`thread_kill`](#process-identity-import), and which of the process's caught signals it takes.
The process owner gives a process-directed signal with a handler to one thread that does not
block it, choosing as Linux does: the main image when the process mask leaves it unblocked,
otherwise the first secondary, in creation order, whose mask leaves it unblocked. While every
thread blocks it, it stays pending in the process. The owner chooses again whenever a thread's
mask, a disposition or the process's threads change, and when the main image's own `SIG_BLOCK`
blocks a signal already pending. The thread it chooses gets the signal in its hint and is woken,
and its `claim_signal` takes it from the process with the sender's siginfo. A signal sent to the
main image with `thread_kill`, or raised by it, is never given to a secondary. Only a secondary
whose start the owner has granted takes process signals. A process-directed signal whose
default terminates or stops acts on the whole process as soon as any thread leaves it unblocked,
as Linux's `complete_signal` does, so it acts even while the main image blocks it or after the
main image's `pthread_exit`. While every thread blocks it, it stays pending in the process. The
owner checks again whenever it chooses a thread, and each time it routes a signal published
outside a send (a timer expiry, a child's exit, or a terminal job-control signal) it wakes the
chosen thread. A process-directed signal whose disposition ignores it, or whose default does, is
discarded as soon as any thread leaves it unblocked, so a handler installed later never sees it.
While every thread blocks it, it stays pending. A thread that waits for such a signal in
`sigtimedwait` therefore needs it blocked in every thread, as `sigwaitinfo(2)` advises.
When resuming a stopped process or routing shared defaults to secondary threads, the owner
takes `SIGILL`, `SIGTRAP`, `SIGBUS`, `SIGFPE`, `SIGSEGV` and `SIGSYS` first, then the other
signals. Within each set the lowest number goes first. A stop holds the rest back until
`SIGCONT`. When a thread unblocks several fatal signals at once, it takes signals sent to
that thread before signals sent to the process. Within each pending set, the same priority
determines which signal ends the process.
Logical PID 1 is never ended or stopped this way: its defaults discard. libc parks a main thread
that called `pthread_exit` with delivery deferred but its mask unchanged, so a caught signal that
mask leaves unblocked still goes to the parked main image and runs no handler; Linux gives it to a
live thread. Unblocking a signal pending on the
secondary delivers it at once: unless
`NO_DISPATCH` is set its handler runs before `signal_mask` returns, a terminating default ends
the process, a stopping default stops it, and an ignoring default discards it. A secondary's
`signal_pending` stores the signals pending on the thread or on the process that the thread's
own mask blocks, as Linux's `sigpending` does. A secondary's write to a pipe with no reader returns `EPIPE` without
raising `SIGPIPE`, and terminal background checks treat a secondary as blocking `SIGTTIN` and
`SIGTTOU`, whatever its mask holds. A child's starting mask follows the order under
[`runtime_proc.spawn`](#process-image-replacement).

After `exec`, the new program's main thread inherits the caller's mask and blocked private
signals. These stay separate from process signals even when both sets contain the same number.
A wait can take each delivery once. Inherited private signals report `SI_USER` without sender
information. If a secondary calls `exec`, signals pending only on the old main thread end with it.
The caller's mask takes effect as exec closes the old image, before the new program starts.
A handler due on the thread runs before the exec begins.

An own-memory member has no mask of its own, and neither does a shared secondary that a member
creates. Both always report every catchable signal blocked: blocking more succeeds and trying to
unblock one returns `-28` (`EINVAL`). Neither has pending catchable signals.
An executor without a runtime process links both calls and they return `-52`
(`ENOSYS`), as `signal` does.

`runtime_proc.signal(0, 6)` (`CRITICAL_ENTER`), `runtime_proc.signal(0, 7)` (`CRITICAL_EXIT`),
and `runtime_proc.signal(0, 8)` (`CRITICAL_EXIT_DISPATCH`) bracket cooperating libc `sigaction`
updates and buffered multi-iovec socket wrappers against rewriter-checkpoint and host-import
signal dispatch. Mode `8` decrements `criticalDepth`, drains deferred signals once the outer
critical section exits, and returns `1` iff an interruption deferred inside that critical
section qualifies for restart under the host's canonical restart class (`0` otherwise).
`runtime_proc.signal(SIGCHLD, mode)` validates and accepts `SA_NOCLDSTOP` (`0x100`) and
`SA_NOCLDWAIT` (`0x200`) flag bits on disposition modes `0..2` (rejecting them on other signals
or `RAISE` with `-EINVAL`); libc preserves those flags across `sigaction` queries and `SA_RESETHAND`
resets, while host-side child-stop suppression and `SA_NOCLDWAIT` auto-reap enforcement land with
`runtime_proc.waitid`. `runtime_proc.signal(0, 4)` (`CHECK_FATAL`) is permitted while a Phase 1
fork landing is pending and returns `+1` in that state (still unwinding immediately on physical
kill).

`runtime_proc.signal(SIGABRT, 9)` (`ABORT`, libc `RP_SIGNAL_ABORT`) terminates the whole process
by `SIGABRT` without reading the signal's handler, disposition or mask: an installed handler, an
ignored disposition or a blocked `SIGABRT` does not stop it. It claims the process exit before
any descriptor, lock or watch is released, so a concurrent `exec` or thread start in the same
process loses, and it does not return. The one exception is a Phase 1 fork child: there `ABORT`
commits the simulated child's exit by `SIGABRT` and returns `+1`, the pending-landing indicator,
so the parent's `fork_restore()` runs as after any other child-mode terminal trigger. Any other
signal with mode `9` returns `-28` (`EINVAL`).
libc's `abort()` is `runtime_proc.signal(SIGABRT, 3)` (`RAISE`), which runs an installed handler
only when `SIGABRT` is deliverable (not blocked or ignored), then `ABORT`, which ends the process
whenever the raise returns. It blocks nothing and writes no `sigaction` state, and neither a
handler that returns nor a blocked `SIGABRT` keeps the process alive, matching POSIX and Linux.

`runtime_proc.claim_signal(info_ptr: u32) -> i32`, `sigsuspend` and `sigtimedwait` reject
own-memory members and the secondaries they create with `-28` (`EINVAL`). On a secondary of a
process row, `claim_signal` takes the lowest caught, unblocked signal pending on that thread or
given to it from the process ([signal mask](#signal-mask)), writes its sender's record, and
returns its number, or `0` when it holds none or a Phase 1 fork landing is pending. A signal sent
with `thread_kill` writes `code = SI_TKILL` (`-6`), `pid` = the process ID and, in `val_hi`, the
sender's uid; one from the process writes what the main image's claim would.
`runtime_proc.interrupted() -> i32` takes the same signal without writing a record: the lowest deliverable handled signal of the
process on the main image, the lowest caught, unblocked signal sent or given to the thread on a
secondary, and `0` on an own-memory member and the secondaries it creates. On the main image,
`claim_signal` validates a 24-byte `waffle_raw_siginfo` output span (`code`, `pid`, `status`,
`val_lo`, `val_hi`, `overrun`, little-endian 32-bit words at offsets 0 to 20) before
consuming any signal, checks job-stop and fatal outcomes,
claims the lowest deliverable handled signal (returning `0` if none is deliverable or a Phase 1
fork landing is pending), writes the coherent metadata record, and returns the claimed signal
number. Standard deliveries write `code = SI_USER` (`0`) or `CLD_*` (`SIGCHLD` child metadata).
POSIX timer notifications write `code = SI_TIMER` (`-2`), `pid = timer_id`, `status = 0`,
`val_lo`/`val_hi` from `sigev_value` (or `timer_id` when created with `WAFFLE_TIMER_DEFAULT_SIVAL`),
and `overrun` (clamped at `DELAYTIMER_MAX`, or `0` for an orphaned pre-rearm delivery).
`sigqueue` deliveries write `code = SI_QUEUE` (`-1`), the sender's logical PID in `pid`, the
sender's uid in `val_hi`, the value in `val_lo`, and zero elsewhere. A value is one word on wasm32,
and only a timer's record uses `val_hi` for the value's high half, so the word is free for the uid of
a record that has a sender. Every field a claim does not name is zero. The kernel never writes past
the 24 bytes ([records in guest memory](#records-in-guest-memory)). libc's
`<wasi/waffle_siginfo.h>` declares the record; from `waffle-v0.4.28` to `waffle-v0.4.30` it ends in a
seventh word, `uid`, which the kernel doesn't write. libc clears the record first, so programs built
with those releases read `si_uid` as 0.

`runtime_proc.sigsuspend(mask_ptr: u32, mask_len: u32) -> i32` implements `pause()` when
`mask_len === 0` and `sigsuspend()` when `mask_len === 8` (rejecting other lengths with
`-28` `EINVAL`). When `mask_len === 8`, it atomically replaces the caller's signal mask (the
process mask on the main image, the thread's own on a secondary), preserving `SIGKILL`/`SIGSTOP`
unblocked, and either form parks on the thread park word across job-stop
and continue until a handled signal runs (or a guest without `__waffle_signal_dispatch`
observes a pending signal), restores the previous mask on normal return (never on Wasm
exception unwind such as `longjmp`/`siglongjmp`), dispatches any newly unblocked signals,
and returns `-27` (`EINTR`).

`runtime_proc.sigtimedwait(set_ptr: u32, signo_ptr: u32, info_ptr: u32, timeout_ptr: u32) -> i32`
implements POSIX `sigtimedwait`, `sigwaitinfo`, and `sigwait`. `set_ptr` points to an 8-byte
little-endian signal bitmask (`SIGKILL` and `SIGSTOP` bits are silently masked off), `signo_ptr`
points to a 4-byte `i32` output receiving the dequeued signal number (`1..64`), `info_ptr` is an
optional (`0` for null) 24-byte `waffle_raw_siginfo` record matching `claim_signal`, and
`timeout_ptr` is an optional (`0` for null, infinite wait) 16-byte `raw_timespec` (`tv_sec: i64`,
`tv_nsec: i32`, `pad: i32`). All non-null spans and timeout fields (`tv_sec >= 0`,
`0 <= tv_nsec < 1_000_000_000`) are validated before consuming any signal or waiting; null
`set_ptr`/`signo_ptr` or out-of-bounds spans return `-21` (`EFAULT`), and invalid timeout fields
return `-28` (`EINVAL`). Any pending catchable signal in `set` is atomically dequeued regardless of
its blocked state or disposition (including `SIGCHLD` metadata, `SI_TIMER` POSIX timer entries and
`SI_QUEUE` values),
writing `*signo_ptr` (and `*info_ptr` when non-null) and returning `0`. A zero timeout never blocks
and returns `-6` (`EAGAIN`) when no signal in `set` is pending; a finite timeout measures elapsed
time against `CLOCK_MONOTONIC` and returns `-6` (`EAGAIN`) on expiry. An unblocked handled signal
outside `set` interrupts a blocking wait under `NOHAND` (never restarted by `SA_RESTART`) and
returns `-27` (`EINTR`), or `+1` if a Phase 1 fork landing became pending.

On a secondary of a process row the process owner takes the signal in one turn: the lowest signal
in `set` pending on the thread, otherwise the lowest pending in the process, whatever the masks
hold. A signal sent to the main image with `thread_kill` stays the main image's. A signal sent to
the thread or to the process wakes the wait. A caught signal outside `set` that the thread's
mask leaves unblocked and that is sent or given to it interrupts the wait.

### Masked poll

`runtime_proc.ppoll(in: u32, out: u32, nsubscriptions: u32, nevents: u32, sigmask: u32) -> i32`
is `poll_oneoff` under a temporary signal mask, which libc's `ppoll` and `pselect` need. The
first four arguments are `poll_oneoff`'s: the same subscription records, including the
`FD_STATE` and `FD_RDHUP` tags, and the same event records and readiness flags, from the same
code. `sigmask` points at an 8-byte set in the format of [`signal_mask`](#signal-mask), or is `0`.
The import takes Linux's name for the call it serves, like `epoll_pwait` and `sigtimedwait`; it
takes `poll_oneoff`'s records rather than `pollfd`, because libc's `poll` already builds them.

The call validates everything before it changes the mask or waits. Records that do not fit in
memory, or no records at all, return `-28` (`EINVAL`), as `poll_oneoff` returns `EINVAL`; event
or count output outside memory returns `-21` (`EFAULT`), and so does a mask that does not fit.
Then, as Linux's `ppoll` does:

- The mask replaces the caller's mask for the whole wait: the process mask on the main image, the
  thread's own on a shared secondary. `SIGKILL` and `SIGSTOP` stay unblocked.
- A signal the mask lets in ends the wait. Its handler runs under the temporary mask, and the
  call returns `-27` (`EINTR`) whatever `SA_RESTART` says (`NOHAND`). A signal blocked before
  the call and pending when it starts ends the wait the same way, so the "block, check, wait
  with the old mask" pattern loses no signal. A descriptor that is already ready wins: the call
  returns its events and leaves the signal pending. The signal wins over an expired clock.
- A signal the mask blocks stays pending and leaves the wait running.
- On a normal return (events, timeout, `EINTR` or a host failure during the wait) the caller's
  mask comes back, and a signal it lets through runs its handler before the call returns. A
  host failure returns its errno, `-48` (`ENOMEM`) for a failed host allocation. An error without
  an errno fails the Worker instead of returning: a fault in the runtime, or the loss of the
  filesystem's owner (`OWNER_LOST`), for example when another tab takes the workspace. A
  `siglongjmp` out of a handler skips the restore, as on Linux.

The call returns `0` with the events written, a negative WASI errno, or `+1` when a Phase 1 fork
landing became pending. A `sigmask` of `0` waits exactly as `poll_oneoff` does, with negative
errnos and the host failures above. A non-zero mask on an executor without a runtime process returns `-52` (`ENOSYS`). An
own-memory member blocks every catchable signal, so a mask that unblocks one returns `-28`
(`EINVAL`) there, before any wait.

### Host-driven signal dispatch and syscall restart

If a guest exports `__waffle_signal_dispatch() -> i32`, the worker bootstrap captures it once
after instantiation before `_start()` runs. The host invokes it iteratively across five
delivery points:

1. Interrupted blocking imports (`Wasi` `fd_read`/`fd_write`/`fd_pread`/`fd_pwrite`/`poll_oneoff`,
   `runtime_fs.fd_flock`/`fd_lock`/`sem_wait`, `runtime_proc.read`/`write`/`tty_ioctl`/`wait_job(0)`/`poll`/`ppoll`,
   owner-backed `runtime_proc.exec_access`, `runtime_proc.exec` before its commit,
   `runtime_proc.spawn` unclaimed cancellation, and
   `runtime_net.connect`/`accept4`/`recv`/`send`), and the [return of every system
   call](#handlers-run-before-a-call-returns).
2. Rewriter checkpoints (`runtime_proc.__waffle_fatal`) on the main image whenever
   `criticalDepth === 0` and no fork landing is pending.
3. Every return from `signal_mask` (without `NO_DISPATCH`) and self-targeting
   `signal(..., RAISE)`, `kill`, `kill_job`, and `kill_group`.
4. `runtime_proc.sigsuspend` / `pause`.
5. Return from a supervised `memory.atomic.wait32` or `memory.atomic.wait64` on any image of a
   [threaded program](#threaded-program-imports), including waits in `pthread_join` and
   `pthread_cond_wait`. A process or job signal sent through the process owner, including one
   from a sibling or the foreground terminal, can wake the main image's wait, and a signal sent
   with `thread_kill` wakes the target secondary's. The image runs eligible handlers after
   clearing its wait registration. Critical sections and the handler nesting limit still
   defer dispatch.

A dispatcher must leave alone the 240 bytes below the stack pointer it finds. LLVM lets a function
that calls nothing keep its locals there without lowering the pointer, and points 2 and 5 can lie in
such a function. LLVM compares only the size of these locals with 128 and then moves down to their
alignment, which takes up to 112 bytes more. So a dispatcher lowers the pointer by 240 before it
writes to the stack, and puts it back before it returns. This also holds for an engine that brings
its own.

No dispatcher can protect `alloca` and arrays of variable length in a function that calls nothing,
because LLVM keeps them below the pointer whatever their size. Compile such code with
`-Xclang -disable-red-zone`. clang ignores `-mno-red-zone` for WebAssembly.

A secondary of a process row takes the signals sent to it and those the process owner gives it
([signal mask](#signal-mask)), at points 1, 3, 4 and 5 and in `clock_nanosleep`, `epoll_pwait`
and `ppoll`.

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

This check covers `wasi_snapshot_preview1`, `runtime_fs`, `runtime_proc`, `runtime_net` and
`runtime_shm`. When no signal is waiting it costs one shared load. Handlers run until none
is due, so a program that keeps sending itself signals can run many before one call returns.
A refusal because the process died or another thread's `exec` replaced it ends the image
without running a handler. Critical sections and pending Phase 1 fork landings defer delivery.
These imports do not deliver as they return:

- `signal` (except as point 3 says), `signal_mask` with `NO_DISPATCH`, `claim_signal`,
  `default_signal` and `interrupted`, which a guest's own dispatch calls around its handlers.
- `thread_kill` and `thread_exit`, which libc calls while it holds its thread locks.
- `spawn` and `wait_job`, which deliver during the call: `spawn` before it writes its diagnostic, and
  `wait_job` in every mode but `CLEANUP`.
- The fork imports, `sleep_reserve` and `sleep_resume`, while the guest's stack is being copied or restored.
- `runtime_gpu` except `completions`: a handler that jumped out of one of these could leave a drawing
  sequence half done. No handler runs while one of them waits either. A signal that ends the program
  still does so at once.
- `wasi.thread-spawn`, which libc calls while it holds a lock.
- `runtime_fs.cwd_route`, which returns a constant and never enters the kernel.

A supervised memory wait can return a spurious success. The guest rechecks its condition and
any deadline, regardless of `SA_RESTART`. A signal preserves a mismatched value or an expired
timeout, including a zero timeout. A stop that interrupts wait entry or resume returns a
spurious success after continue. A later stop inside a handler preserves the wait result.
The wait itself never returns `EINTR` or a signal number. libc notes a handler that ran during the
wait, so that `sem_wait` and `sem_timedwait` can fail with `EINTR`.

`__waffle_signal_dispatch()` returns bit `1` (`RAN`) when a user handler ran, bit `2`
(`SA_RESTART`) when that handler carried `SA_RESTART`, and bit `4` (`NO_RESTART`) with `RAN` when a
`pthread_cancel` request can act at the interrupted call: libc claimed `SIGCANCEL` there, or a
handler returned with one pending. `NO_RESTART` makes the call return `EINTR` even when the first
handler set `SA_RESTART`, so the cancel acts. Restartable imports (`SYS`, including
blocking child-only `runtime_proc.poll` calls with `timeout = -1` and only
`CHILD_EXIT`/`CHILD_STOP`/`CHILD_CONTINUE` subscriptions) restart when the first handler that ran
set `SA_RESTART`, as on Linux, where only the first signal taken meets the interrupted call; non-restartable imports (`NOHAND`: `poll_oneoff`, `ppoll`, generic or
timed `runtime_proc.poll`, `epoll_pwait`, `connect`, and timed sockets) return `EINTR` (or `0` for
`runtime_proc.poll`) whenever any handler ran. When none ran, because another thread took the
signal first, it is blocked, or the dispatcher left it pending, as libc does while it holds a lock of
its own, the wait resumes instead of returning `EINTR`, and its time limit still counts. Raw Wasm guests that do not export
`__waffle_signal_dispatch` receive immediate `EINTR` (or `0` for `runtime_proc.poll`) with the
signal left pending for explicit `interrupted()` / `claim_signal()` polling.

For a guest with a dispatcher, `poll_oneoff`, `ppoll` and `epoll_pwait` look for ready descriptors
before a pending signal, as Linux does. A ready descriptor is returned with its events. Post-effect
delivery (point 1) then runs the handler before the call returns, if the signal mask the call
returns with lets the signal through, so a descriptor that is always ready holds no such signal
back. With nothing ready, the signal ends the wait with `EINTR`, even when the timeout has also
expired. A zero-timeout `epoll_pwait` never returns `EINTR`. `runtime_proc.poll` still looks for a
signal first, also when it waits for descriptors.

Each signal's cell holds its disposition, a pending bit and a blocked bit, so every
transition below is one compare-and-swap of one cell:

- A signal sent while blocked becomes pending whatever its disposition, as on Linux; it does not
  deliver a handler or end the process, though it wakes a thread parked in `sigtimedwait`. Repeated
  sends while it is pending coalesce.
- Changing a disposition to ignore discards the pending delivery, even while blocked.
  Restoring the default discards it when that default ignores the signal (`SIGCHLD`,
  `SIGCONT`, `SIGURG`, `SIGWINCH`) and keeps it when the default terminates. Changing
  between a handler and a terminating default keeps it.
- Unblocking a pending handled signal makes it deliverable; `signal(0, 0)` dequeues it.
  Waffle's libc runs its handler before `sigprocmask` returns.
- A terminating default ends the process only when one observation of the cell shows the
  default disposition, the pending bit and no blocked bit. That same compare-and-swap
  consumes the pending bit, so one delivery claims at most one outcome. Every path takes
  it: a send, a disposition change, a mask change and the exec reset. A sender that saw a
  claimable cell claims nothing if the cell changed before its compare-and-swap; it
  retries against the new cell. The caller whose change unblocks it, or whose `signal`
  call restores the default, ends there.
- Only two paths end a process outside this rule, and both are forced exits rather than
  deliveries: `SIGKILL`, which no disposition or mask can stop, and the explicit
  `default_signal` import, with which a process applies a signal's default action to
  itself.

A spawned child starts with nothing pending. Its mask follows the order under
[`runtime_proc.spawn`](#process-image-replacement), and its dispositions follow the rules there.

#### Errors that leave a signal handler

Whatever a handler throws leaves the import that ran it unchanged and never becomes an errno: a
trap, a stack overflow, a guest exception such as `siglongjmp`'s or `pthread_exit`'s, an exit, or a
JavaScript error. A trap then ends the program with exit status 1 and a diagnostic, as one outside a
handler does, where Linux would end it by `SIGSEGV` or another signal. An overflow ends it [by
`SIGSEGV`](#stack-overflow). A guest that catches the error can go on: the host has cleared the
wait's registration, and later signals run their handlers. A wait under a temporary mask leaves that
mask in place, as a `siglongjmp` does. What the import had already done stays done: bytes a read took
from a pipe are in the guest's memory.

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

On Linux a system call runs on a kernel stack of its own. An import runs on what the guest left of
the engine's stack, so the stack can end halfway through one. That error never becomes an errno. The
import records it and throws a trap, as for any other [exit](#leaving-a-guest), and when the stack has
no room for a trap, the engine's own error leaves instead. The call may have taken effect, in part or
in full, as with a program that `SIGKILL` ends inside a system call. The Worker releases nothing
itself and waits for nothing, because its own state may be half changed. It reports how the program
ended, and the page stops it and recovers what it shared as for a killed program. Output the guest
was told it wrote is still delivered.

A guest should not catch the overflow and run on. Firefox lets a `catch_all` have the engine's error
once any JavaScript `catch` or `finally` has handled it, so every import of the runtime throws a trap
or a fresh error. If a guest catches one all the same, for example because an embedder's wrapper
around an import handled it, the runtime has the overflow on record. The guest then ends at its next
import or checkpoint, or when it returns.

The runtime cannot end a guest for an overflow it never saw. That would take a guest that overflows
in its own code, catches the error, and goes on. Chromium, Firefox, WebKit and Bun did not let a
guest catch such an error in any test.

A JavaScript import of the embedder that recurses without end looks the same to the engine, and ends
the guest the same way. So does one that passes too many arguments in one call, as in
`String.fromCharCode(...bytes)` with a huge array, because engines report that as the same error.

Two places differ, because the program has not begun there. An overflow in the code of a module's
Wasm start section is a failure to start, not a signal. Inside an import that the start section
calls, it is a `SIGSEGV` as anywhere else. A fork child resumes as deep in its calls as its parent
was. It ends by `SIGSEGV` from the moment it may run; before that, an overflow fails the parent's
`fork`.

Every `catch` in the code that a guest Worker loads has to let the overflow out, usually with
`rethrowStackExhaustion` as its first line. It must not turn the error into an errno,
collect it or drop it, and neither may a `finally` block, a promise's `.catch(…)` or the second
argument of its `then`. No test reads the new kernel's code for this yet, so check it by hand.

### Kernel-internal waits are killable only

Some imports wait on the kernel's own state, not on the operation the guest asked for. The main
case is the descriptor lookup that runs before a filesystem lane's attach is acknowledged. Every
import that takes a descriptor runs that lookup first, including `fd_read`, `fd_write`,
`fd_close`, `fd_seek`, `fd_filestat_get`, the directory of `path_open`, and the descriptor
snapshot of `runtime_proc.spawn` and `runtime_proc.exec`.

These waits are killable only:

- A signal whose action ends the process unwinds the wait, and the process ends.
- A job-control stop parks the wait until `SIGCONT`.
- A caught or ignored signal does not interrupt it. The signal stays pending, and the host
  dispatches it at the guest's next delivery point after the wait ends.

No import returns `EINTR` for such a wait, and none restarts because of one. POSIX never
lets these calls fail with `EINTR`, and the wait always ends when the kernel acknowledges the
attach or the owner is lost. Linux waits on internal kernel state the same way, with
`TASK_KILLABLE` primitives such as `mutex_lock_killable`, and gVisor's internal waits likewise
ignore catchable signals. Only the lookup phase is killable only: once the lookup returns, a
blocking operation the guest asked for, such as a `fd_read` on an empty pipe, a blocking
`fd_lock`, or a `path_open` of a FIFO that waits for its other side, keeps the dispatch and restart
rules above.

### Process timers and interruptible sleep

Process timers are serialized on ProcessOwner per logical process, using JS timeout handles
bounded to `0x7fffffff` ms per leg (chunking longer deadlines without 32-bit overflow) and
guarded by `armGen`/`execGen` tokens. On `exec`, all POSIX timers created by `timer_create` are
deleted and their pending timer bits cleared before signal reset; an armed `ITIMER_REAL`
survives `exec` with its absolute deadline and interval intact (delivering `SIGALRM` immediately
after signal reset if overdue). Process exit, fatal signal termination, root release, and owner
stop cancel every active timer handle.

- `runtime_proc.itimer_get(which: i32, out_ptr: u32) -> i32` and
  `runtime_proc.itimer_set(which: i32, new_ptr: u32, old_ptr: u32) -> i32`: read or arm/disarm
  `ITIMER_REAL` (`0`), writing/reading a 32-byte little-endian `waffle_raw_itimerval`
  (`interval_sec: i64`, `interval_usec: i64`, `value_sec: i64`, `value_usec: i64`). `ITIMER_VIRTUAL`
  (`1`) and `ITIMER_PROF` (`2`) return `-ENOTSUP`; other values return `-EINVAL`. `ITIMER_REAL`
  expiry delivers ordinary `SIGALRM`. Once the deadline passes, an armed timer reads 1 µs until
  ProcessOwner processes the expiration, as on Linux. After that, a one-shot timer reads 0 and a
  periodic one reads the time to its next deadline. Expiry follows ordinary signal rules: a blocked
  `SIGALRM` stays pending even when ignored, and an unblocked ignored one is discarded. In Phase 1
  fork child mode, `itimer_get` and disarming `itimer_set` report zero without touching parent
  timers; arming returns `-ENOSYS`.
- `runtime_proc.timer_create(clockid: i32, notify: i32, signo: i32, sival_lo: u32, sival_hi: u32, out_id_ptr: u32) -> i32`:
  creates a per-process POSIX timer (up to 64 active per logical process; `-EAGAIN` when full) on
  `CLOCK_REALTIME` (`0`) or `CLOCK_MONOTONIC` (`1`), writing a positive `i32` timer ID to
  `out_id_ptr`. `notify` accepts `SIGEV_SIGNAL` (`0`) and `SIGEV_NONE` (`1`) optionally ORed with
  `WAFFLE_TIMER_DEFAULT_SIVAL` (`0x100`, setting `sival = timer_id` when `sigevent == NULL`);
  `SIGEV_THREAD` (`2`) and `SIGEV_THREAD_ID` (`4`) return `-ENOTSUP`; other modes return `-EINVAL`.
  In Phase 1 fork child mode, returns `-ENOSYS`.
- `runtime_proc.timer_settime(timer_id: i32, flags: i32, new_ptr: u32, old_ptr: u32) -> i32` and
  `runtime_proc.timer_gettime(timer_id: i32, out_ptr: u32) -> i32`: arm, disarm, or query a
  POSIX timer using a 32-byte `waffle_raw_itimerspec` (`interval_sec: i64`, `interval_nsec: i32`,
  4-byte pad, `value_sec: i64`, `value_nsec: i32`, 4-byte pad). Only `TIMER_ABSTIME` (`1`) is
  valid in `flags`. Relative arming counts from ProcessOwner's reading of the timer's clock;
  `TIMER_ABSTIME` on `CLOCK_MONOTONIC` is an instant on the boot clock every process shares
  ([WASI clocks](#wasi-clocks)). Past its deadline, a
  `SIGEV_SIGNAL` timer reads 1 ns until ProcessOwner processes the expiration, and a periodic
  `SIGEV_NONE` timer reads the time to its next period. Each timer queues at most one
  pending `SI_TIMER` notification; additional expirations before claim accumulate in the overrun
  counter (clamped to `DELAYTIMER_MAX`). Expiry follows ordinary signal rules: a blocked signal
  stays pending even when ignored, and an unblocked ignored one is discarded without altering the
  overrun count. Timer-generated `SIGCONT` always resumes a stopped process immediately at
  expiration even when `SIGCONT` is blocked, ignored, or default. Rearming or disarming discards a
  notification already pending and resets the overrun count, as on Linux;
  `runtime_proc.timer_delete(timer_id: i32) -> i32` cancels the timer and removes any queued
  notification. `runtime_proc.timer_getoverrun(timer_id: i32) -> i32` returns the overrun count
  committed by the most recent delivered `SI_TIMER` for that timer. All four return `-EINVAL` in
  Phase 1 fork child mode or for unknown timer IDs.
- `runtime_proc.clock_nanosleep(clockid: i32, flags: i32, req_ptr: u32, rem_ptr: u32) -> i32`:
  interruptible POSIX sleep (`RestartClass.RESTARTBLOCK`, never auto-restarted by `SA_RESTART`)
  taking a 16-byte `waffle_raw_timespec` (`sec: i64`, `nsec: i32`, 4-byte pad). Supports
  `CLOCK_REALTIME` (`0`) and `CLOCK_MONOTONIC` (`1`), returning `-ENOTSUP` for CPU-time clocks
  (`2`, `3`) and `-EINVAL` for invalid clocks, flags other than `TIMER_ABSTIME` (`1`), or
  out-of-range timespecs. Relative sleeps hold one `CLOCK_MONOTONIC` deadline across spurious
  wakes and `SIGSTOP`/`SIGCONT` stops. When interrupted by a signal, relative sleeps snapshot the
  remaining time strictly before dispatching user handlers and write it to `rem_ptr` (if non-null)
  before returning `-EINTR`; `TIMER_ABSTIME` ignores `rem_ptr`.
- `runtime_proc.eventfd(initval: i32, flags: i32) -> i32`: creates an `eventfd` kernel descriptor
  with initial uint32 counter `initval` and canonical wire flags (`1` `CLOEXEC`, `2` `NONBLOCK`,
  `4` `SEMAPHORE`). `read` requires at least 8 bytes (writing an 8-byte little-endian `uint64`);
  `write` requires exactly 8 bytes and rejects `UINT64_MAX` with `-EINVAL`. `-ENFILE` when 128
  are open in the whole system.
- `runtime_proc.timerfd_create(clockid: i32, flags: i32) -> i32`: creates a `timerfd` kernel
  descriptor for `CLOCK_REALTIME` (`0`), `CLOCK_MONOTONIC` (`1`), or `CLOCK_BOOTTIME` (`7`,
  aliased to monotonic); alarm clocks (`8`, `9`) fail with `-EPERM` and unknown clocks or flags
  (`1` `CLOEXEC`, `2` `NONBLOCK`) fail with `-EINVAL`. `-ENFILE` when 64 are open in the whole
  system.
- `runtime_proc.timerfd_settime(fd: i32, flags: i32, new_ptr: u32, old_ptr: u32) -> i32`: arms or
  disarms a `timerfd` using a 32-byte `waffle_raw_itimerspec` at `new_ptr` (with canonical wire
  flags `1` `ABSTIME`, `2` `CANCEL_ON_SET` accepted on `REALTIME | ABSTIME`), optionally writing the
  previous setting to `old_ptr`. Requires `RIGHT_FD_FDSTAT_SET_FLAGS` (`-ENOTCAPABLE` on narrowed
  aliases).
- `runtime_proc.timerfd_gettime(fd: i32, curr_ptr: u32) -> i32`: writes the current 32-byte
  `waffle_raw_itimerspec` remaining time and interval of a `timerfd` to `curr_ptr`. Requires
  `RIGHT_FD_READ` (`-ENOTCAPABLE` on narrowed aliases). The time left is until the timer comes
  next, so it can be longer than the interval when the first time is further away than that.
- `runtime_proc.signalfd(fd: i32, mask_ptr: u32, flags: i32) -> i32`: creates (`fd == -1`) or
  replaces the 64-bit signal mask (`fd >= 0`, preserving `O_NONBLOCK` and `O_CLOEXEC`) of a
  `signalfd` kernel descriptor using the 8-byte little-endian mask at `mask_ptr` (`SIGKILL` and
  `SIGSTOP` stripped) and canonical wire flags (`1` `CLOEXEC`, `2` `NONBLOCK`). Updating an existing
  descriptor requires `RIGHT_FD_FDSTAT_SET_FLAGS`. `read` requires at least 128 bytes and returns
  exact 128-byte Linux `struct signalfd_siginfo` records claimed from the calling process's pending
  signals (main thread only; secondary threads observe neither readiness nor records). A
  `sigqueue` record carries `ssi_code = SI_QUEUE`, the sender in `ssi_pid` and `ssi_uid`, and the
  value in `ssi_int` and, zero-extended, `ssi_ptr`. `-ENFILE` when 64 are open in the whole system.
- `runtime_proc.pidfd_open(pid: i32, flags: i32) -> i32`: creates a descriptor for the process `pid`,
  which stands for that process also when its number is given to a later one. `poll` and `epoll`
  tell `POLLIN` once the process has ended, and also `POLLHUP` once its status has been collected or
  nobody can collect it any more. `read` and `write` fail with `-EINVAL`. The descriptor always
  closes on `exec`, and the only flag is `2` `NONBLOCK`. `-EINVAL` for a `pid` below 1 or another
  flag, `-ESRCH` when there is no such process, `-ENFILE` when 64 such descriptors are open.
- `runtime_proc.epoll_create1(flags: i32) -> i32`: creates an `epoll` kernel descriptor with
  canonical wire flags (`1` `EPOLL_CLOEXEC`). Rejects unknown flags with `-EINVAL`. Direct `read`
  and `write` fail with `-EINVAL`; `poll` observes non-consuming readiness of the interest list.
  `-EMFILE` when 64 are open in the whole system.
- `runtime_proc.epoll_ctl(epfd: i32, op: i32, fd: i32, event_ptr: u32) -> i32`: adds (`1`), deletes
  (`2`), or modifies (`3`) `(targetOfd, fd)` in `epfd` using the 16-byte wire `epoll_event`
  (`events: u32` at offset 0, `data: u64` at offset 8; `event_ptr` is ignored for `DEL`). Enforces
  `EPERM` on non-pollable targets (regular files, directories, `memfd`, `/dev/null`, opaque host
  streams), `EINVAL` on self-add/non-epoll `epfd`/invalid `op`/`EPOLLEXCLUSIVE` rules, `EEXIST`
  before per-instance (`4,096`) and total (`16,384`) `ENOSPC` watch caps, `ENOENT`, and `ELOOP` on
  cycles or nesting deeper than 4 edges (5 instances). Requires `RIGHT_POLL_FD_READWRITE` on `fd`
  for `ADD`/`MOD` (`DEL` requires only descriptor hold).
  In the new kernel all programs together have room for 2,048 watches. `connect` returns `ENOBUFS`
  and changes nothing when more than 256 of them are for the socket that connects.
  Watches added while that call waits do not prevent `shutdown` from canceling it.
  An `epoll` can itself be watched at most 32 times, by whichever other instances, and `ADD` returns
  `EINVAL` for the next one. This doesn't limit how many files an `epoll` watches. Linux has limits
  for `epoll` in `epoll` too.
- `runtime_proc.epoll_pwait(epfd: i32, events_ptr: u32, maxevents: i32, timeout_ns: i64, sigmask_ptr: u32, out_count_ptr: u32) -> i32`:
  waits for up to `maxevents` ready events (single-payload reply, 16 bytes per event), writing the
  delivered count to `*out_count_ptr` and returning `0`, `-errno`, or `1` on pending fork landing.
  One call may tell only 512 of them, also when `maxevents` is larger. The next call tells the rest.
  Supports level-triggered, interest-keyed `EPOLLET`, `EPOLLONESHOT`, `EPOLLRDHUP`, nested `epoll`,
  and optional atomic `sigmask_ptr` swap. Every return restores the caller's mask and delivers what
  it lets through, including a host failure during the wait, which returns its errno. A
  `siglongjmp` out of a handler skips the restore. Under a `sigmask_ptr`, events that are already
  ready win over a pending signal, which stays pending, as on Linux. Without one they win too
  for a guest with a [signal dispatcher](#host-driven-signal-dispatch-and-syscall-restart), and
  the handler of a signal the caller's mask lets through runs once the reply is written.
  All four event descriptor types are installed with WASI rights
  `RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET | RIGHT_FD_FDSTAT_SET_FLAGS | RIGHT_POLL_FD_READWRITE`,
  support `dup`/`fork`/`exec`/`SCM_RIGHTS` inheritance, and appear in `/proc/<pid>/fd/N` as
  `anon_inode:[eventfd]`, `anon_inode:[timerfd]`, `anon_inode:[signalfd]`, and
  `anon_inode:[eventpoll]`. With `SEEK_SET`, `SEEK_CUR` or `SEEK_END`, `fd_seek` returns position
  zero on `eventfd`, `timerfd` and `epoll` descriptors. On `signalfd` and `inotify` descriptors,
  Waffle returns `ESPIPE` where Linux returns zero. An invalid origin returns `EINVAL`.
  Its cells are initialized once, when it is published; adoption by the supervisor takes them
  as they are, so a signal sent to the child after publication stays pending.

Default actions terminate with a typed signal outcome except `SIGCHLD` (17),
`SIGCONT` (18), `SIGURG` (23) and `SIGWINCH` (28), which leave a running process alive.
Explicit handlers still receive these signals through the same pending-signal table.
Restoring default disposition discards pending delivery for a default-ignored
signal, but selects terminal default action for a pending terminating signal.
`default_signal` applies a signal's default action independently of registered handlers and of
the mask, outside the cell rule above: terminating defaults force a terminal signal outcome,
stop defaults (`19..22`) request a forced logical stop through the process owner (still
honoring POSIX orphan suppression for catchable stops `20..22`, and returning `-58` `ENOTSUP`
on ownerless processes or Phase 1 fork children), and ignored defaults return zero without
revocation or terminal unwind.
An already-selected `SIGKILL` remains authoritative across all these paths.

### Leaving a guest

Some calls end the guest instead of returning: `proc_exit`, a committed `exec`, a fatal signal, and
any call after the process has ended. The guest sees a WebAssembly trap. A trap passes every Wasm
`catch` and `catch_all`, including C++ `catch (...)`, while a JavaScript exception would not.

- Leaving is final for the image. If JavaScript between two guest frames catches the trap and calls
  the guest again, the next host call traps again.
- The runtime turns the trap back into its reason where it called the guest, so exit statuses,
  signals and error reports never show the trap. An `unreachable` or another trap of the program
  itself stays the program's own crash.
- JavaScript that sits between the runtime and the guest, such as an executor's own imports, sees a
  `WebAssembly.RuntimeError`. If it lets the error through or rethrows it, the runtime reports the
  right exit.
- A function that an executor adds or replaces in its `imports` hook is outside this boundary. An
  `ExecutionUnwind` that it throws itself, for example from `context.checkActive()`, stays a
  JavaScript error that a guest's `catch_all` can catch. If it wraps one of the runtime's imports, it
  sees the trap and needs `exitReason` to tell what it stands for.
- An executor that calls a guest export itself and reports errors itself must first ask what the
  error stands for, or it reports a normal exit as a crash. The runtime cannot do this for it,
  because it is not part of that call. `exitReason(error)` from
  `@waffle-os/runtime/adapter/worker` returns an `ExecutionUnwind`, such as `WasiExit` or
  `RuntimeWorkerSignal`, for an exit and any other error unchanged. Rethrow the original error, so
  that guest frames further out cannot catch it.
- Only an `ExecutionUnwind` becomes a trap. Any other error that an import throws reaches the guest
  as it is, and a `catch_all` can catch it.
- A `Wasi` that you construct yourself wraps every function you supply as an import. A supplied
  function with a `v128` parameter therefore fails with a `TypeError` when the guest calls it.
- The trap comes from a small helper module that the runtime compiles in the Worker. Under a content
  security policy that forbids WebAssembly compilation, `new Wasi()` throws, even if the program
  itself was compiled elsewhere.

### Stop polling

`Worker.terminate()` does not stop guest code that is running: Chromium lets it run about 2 s
more, and Safari (including iOS) never stops a Wasm loop that makes no host call. The host
therefore asks guests to stop through the process outcome, which they poll:

- What to poll: `runtime_proc.signal(0, 4)` (or the link loader's injected fatal checkpoint,
  which reads the same state). Poll it periodically while running guest code with no host
  calls, such as from a JavaScript engine's interrupt handler.
  Programs share Workers, so this call is also where such code lets the others run: when the
  program's turn is over, the call returns after theirs. It can therefore suspend the program. In a
  program that shares its Worker, no JavaScript may stand between this call and the program's entry.
- What means stop: the call throws instead of returning `0` once the process outcome is
  `signaled`. It never consumes a handled signal, and it ignores the interrupt cell.
- The interrupt cell is not a stop flag. It is one Int32 word in the process's shared control
  block (`SignalTransport.interrupt` in `proc/signals.ts`, outside guest memory), so Wasm guest
  code cannot read it. Positive values name a signal. While a thread scans for a replacement
  hint, the word stays negative. A concurrent publication marks the scan stale even if it
  publishes the same signal number. Other threads can still dispatch from the pending cells.
  A nonzero value asks the reader to check again. Waits
  use it to wake, and an executor's JavaScript may read it, or `WorkerExecutor.interruptPending()`,
  to decide when to poll sooner. Only `signal(0, 4)` decides whether to stop.
- What the guest must do: nothing in Wasm, where the throw is a trap that no `catch_all` catches
  ([Leaving a guest](#leaving-a-guest)). JavaScript between the poll and the runtime must let it
  unwind and run no more guest code. The worker thread then returns to its event loop and ends,
  which is what frees a memory group member's pages for reuse
  ([Memory groups](memory-groups.md#exit-proof)).
- What the host guarantees: before the broker terminates a single-threaded process's worker
  (kill, runtime disposal, a failed or abandoned launch, or any other physical stop), it selects `SIGKILL` as
  the outcome if none is selected yet, so `signal(0, 4)` throws before `terminate()`. It does so
  at the start of the stop, before the process's filesystem is revoked, so a stopped guest
  reports `SIGKILL` (status 137) rather than exit 1 from the revocation. An outcome
  selected earlier stays (an exit code is not rewritten), and every host call also throws once
  any outcome is selected. A guest that already returned 0 but is still flushing its exit
  output when the stop comes reports 137, as on Linux when a process is killed during its
  exit-time flush: that output was not all delivered. Exec replacement is the exception: the
  old image is stopped inside its exec call, which never returns into guest code once the
  replacement is committed.
- A threaded (wasi-threads) process stops each thread's Worker the same way. Its shared memory
  stays charged until every one of those Workers has proven its exit.
- Then the broker waits, up to about a second, for the worker to report that its guest finished
  (its `exit`, `error`, `cleanup-error` or `observation-error` message, or a worker error), and
  only then calls `terminate()`. A
  polling guest reports within a few milliseconds, so `terminate()` lands on an idle worker. It
  does not wait when no guest code can be running: the guest never entered, already finished,
  or is a memory group member parked in its futex wait, which `SIGKILL` does not wake. The second
  is a hang cap, not a speed promise.
- A guest that never polls still gets `terminate()`, after that wait. On WebKit, `terminate()`
  landing while a guest is still running can crash the page (Playwright WebKit crashed it when a
  guest was returning from a loop of host import calls), so in that rare case the user may lose
  the tab. On WebKit, including iOS Safari, `terminate()` also never stops such a guest's Wasm
  loop: it keeps a CPU core busy until the tab closes.
- An external root embedder that terminates its own worker kills the process through the
  runtime first, or disposes the runtime, which selects `SIGKILL` for every process.

The interrupt cell is an advisory wake hint, not signal readiness. Process poll and
job wait consult the authoritative handled-pending table and fatal outcome without
consuming either. Preview1 polling uses the same readiness through the worker
bootstrap. A worker request with `runtimeProcess` uses its shared signal table. An
executor owning its own `interrupt`, `requestedSignal`, or `signal` adapter must
provide `WorkerExecutor.interruptPending(): boolean` when `runtimeProcess` is absent.
The callback checks handled-pending delivery and fatal outcome without dequeueing;
bootstrap rejects a missing callback before setup or execution, with owned-resource
cleanup and a startup diagnostic. A nonzero hint is never its substitute. A delayed publisher or rearm scan may leave a discarded hint behind;
it must not cause `EINTR` or an early process-poll return. Advisory waits snapshot
the observed word and rescan within 10 ms, including clock-only preview1 polling,
because a same-number publication can leave the hint unchanged.

## Process collection and reuse

Process and job identities are monotonically allocated, non-wrapping incarnations;
shared directory slots are recyclable storage, not identities. Captured process
and job controls carry their incarnation in the same atomic word as the value.
A late Worker cannot adopt a replacement's authority by retaining a shared view.
An outcome is selected only against its process-specific running sentinel, so a
late exit or signal cannot replace a successor's outcome.

`runtime_proc.waitid(idtype, id, options, out)` consumes (or, with `WNOWAIT`, peeks) one matching
direct child's terminal exit, stop, or continue event. With `WNOHANG`, if matching children exist
but none is ready yet (including while a child's resource/filesystem cleanup fence is pending), it
writes 20 zero bytes (`si_pid == 0`, `si_signo == 0`) and returns `0`. Success writes the 20-byte
little-endian `WaitIdResult` record and, for a consuming `WEXITED` wait, immediately completes
logical collection independently of its job. Its shared process slot becomes reusable after its
captured native consumers return. A subsequent wait, or a wait with no matching direct child
(including after all matching children auto-reap under `SIG_IGN` or `SA_NOCLDWAIT`), returns
`-ECHILD` (`-12`). Pipe-owner metadata has been released by the cleanup fence; a consuming wait
never retains it.
An exited but uncollected child remains a zombie and retains process capacity unless the parent
had `SIGCHLD` set to `SIG_IGN` or `SA_NOCLDWAIT` at exit confirmation, in which case the owner
retires the child directly on confirmation without publishing a zombie. If `posix_spawn` fails
to start the program, it returns the error and leaves no child to reap.
A zombie keeps only its identity and exit status: its descriptors close at exit, and the
host drops its spawn's transferred descriptors (and the pipe buffers they pin) once its
Worker has physically stopped, without waiting for the parent's wait or the end of its job.
Choosing an outcome alone is not proof that a Worker's resources are safe to release.
Shared collectibility is published before host exit observers and waiters see the
result. A consuming host wait does not await native termination; pending native
returns can temporarily retain process capacity. See [Process execution observation](process-observation.md).

Poll kind 2 observes a child's readiness through
`ProcessService.childExited(parentPid, pid): boolean`; it never consumes the exit
or releases capacity. Repeated readiness polls leave exactly one successful `waitid`
available. The host-side observation throws ECHILD for a collected or non-child
PID (guest poll returns `-12`). Host `wait` is consuming too; `waitForExit` remains
an asynchronous observation, and explicit host `reap` also consumes a child.

`wait_job` consumes a completed job and releases its remaining shared process
slots. Host records are reconciled by subsequent broker receipts, pumping, or host
child access; physical host-map cleanup is not synchronous with a Worker's consuming
return. The shared consuming claim is authoritative across host and Worker adapters:
a host wait, reap or child observation rejects an already-collected shared child even
before its Worker receipt arrives.
Its nonblocking form reports pending until every live member and its cleanup
fence has settled. Job-empty polling is observational. A job keeps its
leader's typed outcome independently of the leader's process row, and completed
members do not remain in its live membership. Shared job collection is helpable
if a collector stops; host cleanup also reconciles the shared state without
requiring a final Worker notification. An unconsumed completed job deliberately
retains its job row and cached outcome until its consuming wait.

`wait_job(job, flags, out)` writes the 8-byte `WaitResult`;
flags `1` is nonblocking and `0` blocks. Collecting every direct child with `waitid`
does **not** consume its job: `wait_job(job, 1, out)` returns `-EAGAIN` while any
descendant member or its cleanup fence remains pending, then succeeds using the
cached leader outcome after all members finish. A failed leader returns START_FAILED
even after its individual wait and process-slot recycling; a failed nonleader is
reported by its individual wait and never replaces the leader result. Only consuming
`wait_job` itself
makes a repeat return `-ECHILD`. Unknown job IDs return `-ESRCH` (`-71`). Spawn
selectors are unchanged: `0` and `-1` create foreground/background jobs, and a
positive selector joins an existing live job.

### Caller-owned independent jobs

Spawn JSON accepts optional `jobLifetime: "caller-fatal" | "independent"` only
with a new-job selector (`0` or `-1`). Omission means `independent`; existing
foreground/background and detached-job behavior is unchanged. Unknown values,
null, and specifying a lifetime with a positive join selector return `-EINVAL`
before reservation. Joins inherit the existing job's policy. The authenticated
spawning process supplies the immutable lifetime owner; no JSON owner PID is used.

When that owner's immutable outcome is `signaled`, the host seals its caller-fatal
jobs, selects SIGKILL for their remaining members, and closes nested owned jobs.
Independent jobs and unrelated siblings survive. Ordinary exit (including status 137) and startup failure disarm the relation without killing children. Original
owner identity is separate from the mutable control ancestry used for wait authority.

The host releases owner descriptors before awaiting child cleanup. Owner completion
is withheld until owned members pass their existing filesystem/adapter fences,
their physical stops (including late acquired launch handles) settle, and their
jobs are collected through the existing incarnation-tagged consuming claims.
Queued accepted spawns are included; cleanup never blocks their admission queue.
Fence or physical-stop failure stays unconfirmed and diagnostic. No timeout,
guest Drop, second collector, or replacement child outcome completes this barrier.

### Process-tree labels (`cgroup`)

Spawn JSON accepts an optional `cgroup` string of 1 to 256 UTF-16 units; other values
return `-EINVAL`. The label is fixed when the process is reserved and inherited by
every descendant, whatever job it selects: joined, background (`-1`) and new foreground
(`0`) jobs alike, worker-spawned children included. Exec keeps it, and exec JSON that
names `cgroup` returns `-EINVAL`. Only a process with no label may choose one for a new
child process. A labelled process may repeat its own label or omit it, and a thread
(`processKind: "thread"`) always shares its process's label; any other value returns
`-EPERM` (`-63`), so no descendant can leave the tree. Only an own `cgroup` field counts;
an inherited property neither sets a label nor rejects exec. There is no call that changes
a running process's label.

`ProcessLifecycle.cgroup` exposes the label to the embedder. A network helper created
with that lifecycle as `owner` reports it on its listeners:
`getListenerSnapshot()` returns `{ kind: "process", pid, job, cgroup }`, with `cgroup`
absent for an unlabelled owner.

### Signal-preserving cleanup wait

`wait_job(job, 2, out)` is **CLEANUP**. It preserves pending handled signals while
waiting for both safe resource confirmation and physical retirement, then writes
the same typed eight-byte leader result and consumes the job. A prior individual
child wait is optional. Flags `0` and `1` keep their existing semantics; `3` and
other flags are invalid. CLEANUP does not send a signal: a live caller first kills
the job if cancellation is required, then makes one cleanup wait.

CLEANUP registers existing job/directory and caller-revocation notifications before
scanning readiness and waits on their shared sequence without timer retries. A
handled pending signal is neither consumed nor re-emitted. A fatal caller outcome
uses the existing process-signal unwind; host lifetime cleanup continues after the
guest can no longer run. The full output span is validated before collection and
reacquired after callbacks or memory growth. Caller/job authority is unchanged;
waiting on the caller's own member job returns `-EINVAL`. Hosts without a proven
notification route return `-ENOTSUP` (`-58`). Failed physical retirement returns
`-EIO` (`-29`) without consuming the job or fabricating its leader outcome.

`ProcessService.jobCleanupReady(callerPid, job)` supplies the nonblocking predicate.
Shared job rows carry lifetime and physical-retirement state in the existing
directory, with current readers and writers using the same layout. Native hosts
use `registerJobCleanupWake` and caller revocation alongside the existing wake;
ordinary job/poll wake behavior is unchanged.

Host adapters can provide `SupervisorOptions.retire(pid)` to join physical
controller cleanup when loading or launch fails before returning a process handle.
During whole-runtime disposal the existing broker first fences all consumers,
starts their captured handle stops, and then settles controller stops. Handle-only
completion is separate from final retirement so a parent's owned-child barrier
cannot form a shutdown cycle. Coordination hooks remain on the owning supervisor;
they are omitted from the borrowed `RuntimeSupervisor` capability.

An externally executed `createRoot`/adopted root has no supervisor-owned launch
handle to certify physical termination. CLEANUP on a job containing such a root
returns `-ENOTSUP`; ordinary waits are unchanged. External roots cannot join a
caller-fatal job through root adoption. They can own one: an adopted runtime root
(a shell or Bun page root) spawns `caller-fatal` children and waits with CLEANUP.
Spawned child reservations, including worker-transport children, carry the tracked
launch/stop lifetime for this contract.

Host control fields in `ProcessContext`, `SignalTransport`, `SpawnReservation`
and `ProcessABIOptions.wait` use `ControlCells` (`Int32Array | TaggedCells`). Outcome
fields use `OutcomeWord` (`BigInt64Array | OutcomeCell`). Import `ControlCells`,
`TaggedCells` and the `controlLoad`/`controlStore`/other control helpers from
`@waffle-os/runtime/adapter/host`; they accept both standalone and tagged words. `claimOutcome` and
`readOutcome` accept that union, so consumers must use those helpers rather than
raw atomics on outcome fields. `AdmittedSpawnReservation` also carries the published row's
`rootPid` and optional `controlParent`; `SharedJobIdentity` carries optional `controlParent`.
Cells are local class instances, not worker messages. Use `serializeOutcome` /
`reviveOutcome` and `serializeTaggedCells` /
`reviveTaggedCells` from `@waffle-os/runtime/adapter/node` for Node transports when carrying them in `postMessage`,
`workerData`, or a `MessagePort`. Transfers contain only shared memory and captured
identity data; receiving code rebuilds the class and checks the shared lifecycle
word, never adopts a recycled row's current identity. A job outcome's lifecycle id
is its job id, independently of the leader pid used by its running sentinel.
`WorkerProcessTransport` already carries a cloneable directory handle; obtain its
local cells with `workerProcessState` rather than embedding that returned state in
its payload. The browser broker serializes its explicit outcome before posting.
Captured stale tagged controls/outcomes throw `ProcessError(SRCH = 71)` and cannot
read or change the next occupant of the recycled slot. These are matching-package
host contracts, not version-negotiation paths.

Parent retirement collects completed children and forwards live descendants'
controlling ancestry, preserving permitted signal and wait authority through
compressed control-parent links. Immutable root ownership separately retains the
controller, output, and shutdown lifetime after intermediate controllers disappear;
it does not grant arbitrary ancestors signal authority while a direct owner lives.

The process service enrolls a PID before it exports descriptors. The PID owns its writer
publication cursors and reader close markers. The pipe owns the consumption cursor of each
writer ring. Revoking a PID stops its publications and markers and freezes every consumption
cursor in that registry, including those of closed writers. A read commits only if it advances
the cursor it copied from. A live reader can replace a frozen cursor at the same position and
retry. A stopped reader cannot commit a late copy.

The registry holds up to 65,536 tagged cells. A cell can be reused only after its last hold
drops, and retires when its tag runs out. Admission leaves room for cursor replacement.
If no replacement fits, a read returns the bytes already taken or `ENFILE` if it took none.
The unread suffix stays in the pipe.

## Runtime-authored error diagnostics

When a failure after entry wins the process outcome, that Worker writes the diagnostic
to fd 2 before releasing descriptors and acknowledging completion. A competing failure,
an earlier exit or a signal that already won leaves no diagnostic to drain. A signal
that arrives during delivery cannot replace the selected outcome.

The Worker binds stderr before formatting the error. Each attempt requires the same
binding and write permission. Closing, replacing or narrowing fd 2 stops the drain,
even if the new descriptor refers to the same file. A terminal must still be a live
slave held by the image. Its normal output processing and job control apply. A denied
write cannot suspend the exiting job or signal another process. The guest and shell
remain responsible for terminal modes.

A short write advances by the accepted source bytes. An immediate refusal with
`EAGAIN` yields to the event loop. A regular file gets one staged write per attempt
at its shared offset or, for append, the end selected under the file lock. Contention
can refuse an attempt before it starts. The Worker never retries bytes that might
already have reached the file, even if notification or synchronization failed.

Only positive progress renews the five-second deadline. It covers lookup, delivery
and dependent cleanup. The host receives any unwritten count or, after an uncertain
write, the confirmed prefix, unconfirmed span and remaining unsubmitted count.
Independent cleanup continues. An unconfirmed release requires the broker to fence
the Worker before reclaiming its resources. Ordinary guest writes and exits retain
their existing behavior.

Adapters can use `drainDiagnostic` and `DIAGNOSTIC_STALL_TIMEOUT_MS` from
`@waffle-os/runtime/adapter/worker` and `@waffle-os/runtime/adapter/node` without
loading browser globals. Standalone streams use immediate `tryWrite` and standalone
files use `tryWrite` or `tryAppend`.

## Mixed notification waits

The browser broker shares a notification Worker among guests that use the same worker source.
The helper starts on the first connection and stops when the last connection closes.
The runtime supplies a default helper for its built-in Preview 1 launcher. A custom launcher
can attach a helper through `workers.notification` on the runtime or `notificationWorker` on
`BrowserProcessBroker.launchWorker()`. Both Workers require shared memory. The guest
Worker's lifetime observer also needs `Atomics.waitAsync`; the helper uses only blocking
waits in its own child Workers. The guest remains free to block synchronously.

`bootstrap()` supplies `context.notifications: NotificationWaitScope | undefined`
and `context.signal: AbortSignal`. Arm the scope in the awaited `instantiated`
hook, before guest entry. Pass the guest's `NetHost`, `ProcessABI` and current
process poll subscriptions to `await notifications.arm({ network, process,
subscriptions })`. An arm failure prevents entry and disposes the scope.
External revocation cancels an unresolved arm without waiting for the helper to
reply. The signal also aborts on ordinary bootstrap completion.

The returned `NotificationWaitSet` has these operations:

```ts
sample(): NotificationSample;
wait(observed: NotificationSample, deadline: number):
  "ok" | "not-equal" | "timed-out" | "closed";
setProcessSubscriptions(subscriptions: readonly PollSubscription[]): void;
dispose(): void;
```

Call `sample()` **before** reading readiness. If no operation is ready, call
`wait(sample, deadline)`. The sample contains both the common sequence and the
source generations, so a publication racing the readiness scan cannot be lost
while the relay is catching up. `deadline` is one absolute value in the host's
monotonic `performance.now()` domain, or `Infinity`. Keep that same deadline after
unrelated wakes. Treat wakes as hints and repeat the normal readiness reads.
The helper never drains a watch, reads a pipe or consumes network news.

The helper observes the actual filesystem watch word at `cells[3]`, network ring
GEN0 and process common wake. `NetHost.registerNotificationSink()` also forwards
host-local news synchronously and returns a detach function. Forwarding does not
clear `localNews`; `poll(0)` and normal network drains keep their existing behavior.
`NetHost.notification` alone covers GEN0, not local news.

The helper waits on those words only while the guest is parked. Before `wait()` blocks, it
stores a fresh park id in the connection state and sends it with the source values it
observed. It rechecks the sources after storing the id and clears the id when the blocking
call returns. Ids are never reused for a later wait. The helper publishes on the first
difference, or on a wake of a word still at its parked value, only by consuming the active id
with a compare-exchange. A retired park never publishes, and a failed claim means the guest
is running or a newer park is on its way, so the helper drops it. Source traffic while the guest runs costs the helper nothing, and a guest that
never blocks in `wait()` starts no blocking wait Workers. A malformed request fails that
guest's connection: the guest receives an error reply and the page fences its state.

Filesystem revocation and reap advance the watch word as well as notifying it, because they
can make a watch readable. A park taken before a revocation therefore differs by value, even
when the notify landed before the helper registered its wait.

`covered` is conservative. Process registration with `registerPoll(subscriptions,
"shared")` owns no guest-local release callbacks and covers only sources already
publishing to the process common word. Independent streams, terminal/resize
sources and CHILD_START remain uncovered. Their presence caps each wait at the
existing 10 ms fallback. Changing subscriptions recomputes coverage. Existing
`runtime_proc.poll` and ordinary local `registerPoll()` behavior are unchanged.

The broker installs external ownership before launch and revocation registration.
It fences the common state and removes the guest's connection from the helper on revoke,
startup failure and guest completion, and before physical guest termination. Removal settles
once the helper has dropped the connection, or once the helper Worker is terminated when that
was its last connection. One guest's malformed message fails only its own connection. Broker disposal joins
its physical stop operations before retiring ownership. On browsers,
`Worker.terminate()` has no exit-event promise; on hosts returning a termination
promise, disposal awaits it. No cleanup depends on running a guest closure after
termination. A local scope dispose detaches local news forwarding, rejects an
unresolved arm and wakes blocked waiters. Cleanup continues after release or send
errors. Repeated disposal does not repeat releases; a scope reports its retained
first cleanup error to the caller. Bootstrap includes that error in its cleanup
diagnostics.

Manual embeddings can use `createNotificationBridge(workerUrl)` from
`@waffle-os/runtime/adapter/host`, transfer its `connection.port` with the
connection to the guest. In the guest, import `NotificationWaitScope` from
`@waffle-os/runtime/adapter/worker` and construct it with `(connection, fs)`.
The external owner must call and await `bridge.dispose()` before terminating the
guest or releasing its resources. The broker performs that ownership work for
its launched Workers.

## Memory group imports

`runtime_shm` exists only for a member of a [memory group](memory-groups.md). Addresses are
guest addresses in the shared group memory. Every import returns a negative WASI errno on failure:
`-EAGAIN` (`-6`) for a full metadata table, `-EBADF` (`-8`) for an unknown or unowned handle or pin,
`-EINVAL` (`-28`), `-ENOMEM` (`-48`) when the page budget or group address space is exhausted, and
`-ESRCH` (`-71`) for a target that is not a live member. Output records are little-endian u32.

```text
group_grow(pages) -> old page index of a fresh member-owned chunk
shm_create(len, align, out{handle, addr}) -> 0        caller holds the zeroed region
shm_attach(handle, out{addr}) -> 0                    +1 hold for the caller
shm_detach(handle) -> 0                               -1 hold
shm_pin(handle, out{pin}) -> 0                        caller must hold; pin owned by caller
shm_route(pin, pid) -> 0                              owner hands the delivery to member pid
shm_route_group(pin: u32) -> i32                      owner hands the same pin to its group; 0 on success
shm_accept(pin, out{handle, addr, len}) -> 0          owner only: +1 hold, pin consumed
shm_unpin(pin) -> 0                                   member owner, or any launched member for a group pin
shm_publish(kind, primary, companion, meta, out{token}) -> 0   caller holds both regions
shm_publication_open(token, kind, out{primary, primary_addr, primary_len,
                     companion, companion_addr, companion_len, meta}) -> 0   +1 hold per region
shm_withdraw(token) -> 0                              publishing incarnation only, once
futex_wait32(addr, expected: i32, timeout_ns: i64) -> 0 ok, 1 not-equal, 2 timed-out
futex_wait64(addr, expected: i64, timeout_ns: i64) -> same
futex_wake(addr, count) -> native waiters notified plus pending watches hit
futex_watch(addr, expected: i32, out{id}) -> 0
futex_unwatch(id) -> 0
parallelism() -> the group's reported parallelism
```

`group_grow(n)` grants exactly `n` pages without speculative leases. A one-page call adds at
most 64 KiB to the owner's backing charge, or zero when reusing a free range. Granted heap
pages remain owned until the member physically stops; free backing stays charged until the
group ends. Fixed backing is reserved separately at group creation. See
[heap acquisition and retention](memory-groups.md#heap-acquisition-and-retention) for the
profile's bounds and their limits.

`group_grow` chunks need not be contiguous with earlier ones. A negative `timeout_ns` waits
forever. Both widths require natural alignment and use the guest address. JavaScript
`Atomics.notify` and Wasm `memory.atomic.notify` can wake a parked member. `futex_wake` spends
`count` first on native waiters, including raw JS and Wasm waiters, then on pending watches
in registration order. Use `0xffffffff` to wake all.

In JavaScriptCore, waits longer than 16 ms use successive native waits with one deadline.
The waiter loses its place in the queue at each step. A bare notify between steps is lost.
Change the word before notifying and recheck the condition on return. If the word still
differs at the next step, the wait returns `0` even if `futex_wake` returned zero or used
the count for a watch. More waiters can therefore make progress than the return value indicates.

After every admitted agent has had native termination attempted, with no reserved member
or earlier unresolved admission, the owner irreversibly seals the group to new members.
It closes each current or retired incarnation's private wait record before notifying all
waiters once on its pending address. A raw waiter on the same cell may receive a spurious
`ok` during teardown. Releasing one member with live siblings closes its record without
notifying the address.

A member checks for closure before waiting, before each further step and on return. A closed
wait throws instead of resuming guest code on pages another member may now own. A notify
between the check and the native wait can miss. A stepped waiter can then sleep for one more
step, at most 10 s. On engines that use a single native wait, closure alone cannot end that
sleep. It needs Worker termination, a later notify or a timeout.

An external root's embedder calls its exact `RootMemoryGroupMember.terminating()` in
`finally` immediately after invoking native terminate, before awaiting its result, including
when invocation throws. `stopped()` remains the assertion after successful physical stop
and cleanup. Broker-owned native stops perform the same ordering. A failed stop retains
capacity and backing debt. Neither cancellation nor a native terminate return proves memory
reclamation. Raw Wasm `memory.atomic.wait32/64`, guest busy loops and other service waits
are outside this cancellation path and can keep a stopped group's backing reserved on WebKit.

`shm_route_group` converts the current launched caller's own member pin to a group pin in
one owner step. It keeps the same unsigned 32-bit pin ID and changes no hold, pin count,
quota charge or backing charge. Unknown, unowned and already group-owned pins return
`-EBADF` without mutation. The pin survives every individual member's release and is
dropped at group end, or earlier by `shm_unpin` from any current launched member of that
same group. Concurrent unpins have one success, then `-EBADF`. `shm_route` and `shm_accept`
return `-EBADF` for group pins. Reserved, retained, released and replaced incarnations
gain no request authority. Ordinary member pins are unchanged.

Pin IDs use the caller's implicit group namespace. Equal numbers in different groups name
independent pins; no import selects another group's state. All u32 values, including IDs
above `0x7fffffff` passed as signed Wasm i32 arguments, retain their full unsigned value.
Group pins count against the existing total pin limit. A region frees only after its last
hold, pin and publication are gone. Releasing a region makes its pages reusable, without
reducing the group's logical high-water backing charge or proving physical memory return.
See [Regions and transit pins](memory-groups.md#regions-and-transit-pins) for guest cleanup.

`shm_publish` returns `-EINVAL` for a zero `kind` or equal `primary` and `companion`, `-EBADF` when
the caller does not hold a named region, and `-EAGAIN` when the publication limit or token space is
exhausted. A `companion` of zero means none. `shm_publication_open` returns `-EBADF` for an unknown,
withdrawn, other-group or wrong-kind token, and takes nothing. A module-style publication reports a
zero companion in all three companion fields. `shm_withdraw` returns `-EBADF` for repeats and for
any caller other than the publishing incarnation. Publication tokens and region handles are
unsigned 32-bit values read from output records. See
[Publications](memory-groups.md#publications).

Poll subscription **kind 7, FUTEX**, uses a watch ID. It is ready while `*addr != expected`, and
from the first `futex_wake` that hits the watch until `futex_unwatch`. Readiness consumes nothing.
Each watch is hit once: a wake selects only pending watches, so successive or concurrent partial
wakes reach distinct watches. Output records are validated before any owner state changes; an
invalid span returns `-EINVAL` with nothing created, held, pinned or consumed.
A hit increments the process directory's common wake word, so a member polling on that word parks
until it. Kind 7 is `-EINVAL` in a process that is not a group member.

## Network and preview

The network helper performs injected `fetch` operations and writes responses to a shared ring. The host side exposes nonblocking handles and preview HTTP framing. Preview routing and service-worker registration are consumer policies; Waffle exports the routing and protocol services without choosing a URL scope.

Shared hosts also carry pathname and abstract Unix stream sockets through `listenPath` and `connectPath`. The helper acknowledges `unix-listen`, `unix-connect`, `unix-shutdown-read` and `unix-close` through the same 12-byte reply cell. Socket nodes report Preview1 filetype 6 (`SOCKET_STREAM`). See [Unix-domain stream sockets](unix-sockets.md).

### Outbound connector

`RuntimeNetwork.createHelper` accepts an optional page-owned `connect?: NetConnect`. The connector
is called only for non-loopback `tcp-connect` requests and receives `{ host, port }` without a DNS
lookup in Waffle. It returns a `NetOutboundStream` with `readable`, `writable` and the actual remote
`PeerAddr`. Waffle does not import relay or carrier modules.

A configured non-loopback connect returns a handle immediately with `TCP_PENDING = 1` and local port
zero. The ring later carries `Kind.Open` with `{ local, peer }`, or `Kind.Error` with the mapped
`NetConnectError` code. While connecting, `read` and `write` return `AGAIN`, readiness is false,
and address calls return `ENOTCONN`. A shutdown is remembered until open. Close aborts a pending
connector; helper disposal cancels every connector stream.

The helper limits unread inbound bytes and unsettled outbound writes to 1 MiB per direction. A
`tcp-read` acknowledgement releases inbound credit; `Kind.Writable` releases a blocked writer.
Target EOF is `Kind.End` and does not prevent guest writes. Shutdown closes only the local write
side, while full close closes the write side gracefully and cancels reads.

### Loopback stream read counts

Shared hosts pass a four-byte `read` cell with loopback `tcp-connect`, `unix-connect` and both
families' `tcp-accept` requests. The guest's control grant pays for it. The helper counts deliveries
from the moment the connection opens, including data sent before accept. Connect and accept wait
for the helper to register the cell before the guest can read. The guest updates the count
before each read returns. The helper compares that count with the bytes it delivered, even if
the guest exits before the last `tcp-read` credit reaches the helper.

Both counts wrap modulo 2³¹. The 1 MiB receive window keeps the gap smaller than a full turn.
Once `SHUT_RD` drops a byte, the guest stores −1 permanently. Returning credit for discarded
bytes can then let the sender run through any number of turns without hiding an unread byte.

On a Unix stream, `SHUT_RD` waits for the helper to stop the peer's writes
(`unix-shutdown-read`). Later writes fail with `EPIPE` and add no unread bytes.
The reverse direction stays open. Closing with unread bytes resets the peer. Its writes fail
with `EPIPE` and leave `ECONNRESET` for one read after any queued bytes. Later reads return EOF.
A fully drained close goes straight to EOF after the queued bytes.

### Loopback TCP close

A listener close or helper disposal resets every unaccepted TCP connection, even with no data.
A connection stays unaccepted until the helper registers the accept. On an established connection,
closing with unread bytes resets the peer. Queued reply bytes remain readable. The first write
or the first read after those bytes reports the error once, even if the write learns of the reset
before the ring delivers the reply. A partial syscall returns its byte count and leaves the error
pending. Later reads reach EOF and writes fail with `EPIPE`.

A peer that only shuts down its writes can still read more data. After a clean full close, the
first nonempty TCP write succeeds and draws a reset. An empty write leaves that first write
available. The next write fails with `EPIPE` and reads stay at EOF after any queued data.
The ring and kernel sockets share this decision. A preview client that cancels a request,
rejects a receipt or is disposed resets its TCP connection immediately. A completed HTTP
response or an orderly raw connection close ends it gracefully.

A pending reset takes precedence over local read or write shutdown. If the peer already sent FIN,
reads stay at EOF and a reset leaves `EPIPE` for a write. A reset after peer FIN and local write
shutdown has no effect.

### Preview 1 launch sockets

Preview 1 has no standard `connect` import. A launcher can bind an already-connecting socket
at an explicit fd. Arbitrary unmodified programs cannot initiate connections through a missing
standard import. Unknown imports still fail linking. A launcher can also bind a virtual loopback
listener for standard `sock_accept` calls. This exposes no OS listener or inbound relay.

`@waffle-os/runtime/adapter/host` exports `createPreview1Network(runtime, options)` and the types
`Preview1NetworkOptions`, `Preview1SocketBinding`, `Preview1NetworkConnection` and `Preview1Network`.
The required `sockets` array contains `Preview1SocketBinding` records. Pass
`egress: { connect }` for outbound TCP and `owner` to associate the helper
with the admitted process image.
Each binding is either `{ fd, socket: { connect: { host, port } } }` or
`{ fd, socket: { listen: { host, port } } }`. Targets use the existing `NetHost` connect and
virtual loopback bind rules. Wildcard binds still stay inside this runtime. The fd must be a
unique integer in `0..0x7fffffff`. Connect ports are in `1..65535`; listen also accepts port zero
for an ephemeral virtual port. Preview 1 has no standard address-query import.
The selected executor's `hostCallFd` is reserved for its host-call trampoline. Bootstrap rejects
socket bindings at that number with `ENOEXEC` before opening sockets or installing descriptors.
The launcher still disposes its network helper on this startup failure. Accepted descriptors
also skip that reserved number.

The function snapshots bindings before awaiting `runtime.network()`. Empty bindings resolve to
`undefined` without activating networking or process services. Nonempty bindings create a helper
on the responsive owner and return a single-launch `{ connection, dispose() }` owner. The
connector, credentials and Web Streams stay in that owner's realm. `dispose()` is idempotent.

`BrowserProcessBroker.launchWorker(context, { network, ...options })` takes this owner, transfers
its port and supplies `RuntimeWorkerRequest.network`. It disposes the helper on launch failure,
worker error, ordinary exit, revocation and physical stop. Do not pass the owner through
`request`. A manually launched worker instead receives `network.connection` in its request and
transfers `connection.port`; that launcher must dispose the owner on every exit and failed setup.

The exact cloneable connection payload is:

```ts
interface Preview1NetworkConnection {
  readonly ring: SharedArrayBuffer
  readonly port: MessagePort
  readonly sockets: readonly {
    readonly fd: number
    readonly socket:
      | { readonly connect: { readonly host: string; readonly port: number } }
      | { readonly listen: { readonly host: string; readonly port: number } }
  }[]
}
```

The ring is Waffle's single-producer helper response ring. The port carries existing `NetRequest`
messages to that helper. Each shared host reserves a private 12-byte reply cell from its
control grant before guest entry. TCP and Unix calls use it one at a time. The host clears the
completion word before sending and reads the result only after the helper completes the call.
A Unix path request may complete asynchronously. A nested call cannot reuse the cell while
the sender is active or a reply is outstanding. Standalone hosts allocate no reply cell.

The descriptor-only `tcp-ready` request is `{ type: "tcp-ready", id, reply }`; its 12-byte reply contains completion 1, status
1 for writable or 0 for blocked, and value 0. Existing `tcp-write` reply bytes are unchanged. No function, helper instance, stream,
relay endpoint, token or credential is part of this payload. The generic bootstrap dynamically
loads the descriptor adapter only when socket bindings exist, reserves their exact numbers before
preopen placement, and installs them before instantiation. The root preopen moves from fd 3 to
the lowest free number. Socket targets 0, 1 and 2 replace default stdio. `inherited_fd` includes these sockets; `fd_prestat_get` excludes them.

A socket is a `Stream` with `kind: "socket"`. `fd_kind` returns 5. Both `fd_fdstat_get` and
`fd_filestat_get` report `SOCKET_STREAM`, filetype 6, or `SOCKET_DGRAM`, filetype 5, for a
`runtime_net` datagram socket, in every thread of the process. The kernel publishes the socket type in the
descriptor's slot, so an inherited descriptor reads it without a request. Its rights allow read, write, setting fd
flags, filestat, polling and shutdown. Listeners additionally carry `SOCK_ACCEPT`, right bit 29.
Accepted descriptors receive the listener's current rights without `SOCK_ACCEPT`, with zero inheriting
rights. Duplicate fds share flags, the handle and its final-close
lifetime. Passing a socket to a `runtime_proc` child returns `NOTSUP`, errno 58, before descriptor
export. Sockets may be rebound within the same process with `fd_reopen` or `dup`.

| Import                                                   | Socket behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sock_send(fd, iovs, count, flags, out_written)`         | Flags must be zero, otherwise `NOTSUP`. It waits for open and for credit until every byte is accepted. With `FDFLAG_NONBLOCK` it returns what fits, or `AGAIN`. If the page has no memory, it returns what was accepted, or `NOBUFS`. After write shutdown, writes return `PIPE`. A failed connect returns its mapped errno on the first send and `PIPE` on later sends.                                                                                                                                 |
| `sock_recv(fd, iovs, count, flags, out_read, out_flags)` | Flag 2 is `RECV_WAITALL`; it reads until full, EOF or error. Nonblocking calls return available partial bytes, or `AGAIN`. `RECV_PEEK` and unknown flags return `NOTSUP`. EOF returns zero bytes. Success writes zero to `out_flags`.                                                                                                                                                                                                                                                                    |
| `sock_shutdown(fd, how)`                                 | `1` discards and ends local reads without a wire FIN. `2` sends FIN after queued writes. `3` does both. Other values return `INVAL`. Peer FIN still permits writes.                                                                                                                                                                                                                                                                                                                                      |
| `fd_read`, `fd_write`                                    | Same descriptor I/O without socket flags.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `poll_oneoff`                                            | Uses the existing multi-source readiness wait and the network ring's notification word. FD_READ reports buffered bytes in `nbytes`. A listener is read-ready while an accept is pending, with `nbytes` zero; it is never write-ready unless reporting an error. Readiness does not consume a connection. Errors appear in the event's errno. A peer FIN read event has HANGUP but does not end the local write side. FD_WRITE becomes unavailable when credit is exhausted and resumes after `Writable`. |
| `fd_close`                                               | The last reference closes gracefully, or resets a loopback TCP peer whose bytes the guest left unread, discarded ones included. Worker or owner disposal closes loopback connections the same way and resets other outstanding streams, including pending opens.                                                                                                                                                                                                                                         |
| `sock_accept(fd, flags, out_fd)`                         | A listener waits for a pending connection, or returns `AGAIN` when its own `FDFLAG_NONBLOCK` is set. Flags must be zero or `FDFLAG_NONBLOCK` 4, otherwise `INVAL`. They set the accepted socket's flags independently of the listener. Success writes a new fd as little-endian u32. A connected socket returns `INVAL`.                                                                                                                                                                                 |

For every `sock_*` call, a valid non-socket fd returns `NOTSOCK`, errno 57; an absent fd returns
`BADF`, errno 8. The adapter's `HOST_CALL_FD` special case in `sock_send` stays first and unchanged.
Socket iovecs and result spans are validated before I/O; faults return `FAULT`, errno 21.
Accept validates flags and the entire output span before consuming a connection or allocating a
socket descriptor. Errors leave the output and pending accept unchanged. Each accepted TCP
connection needs four grant bytes for its read count. Refusal returns `NOMEM` without charging
the grant. Polling and writing on an established socket consume no additional reply bytes.
Listener read, write and shutdown return `NOTCONN`, errno 53, or the original bind error. Non-loopback listen returns
`NOTSUP` even with an outbound connector. A bind conflict reports `ADDRINUSE`, errno 3.
Closing the last listener reference resets queued unaccepted connections but preserves accepted
sockets. Accepted sockets use the existing duplex I/O, EOF, shutdown, polling and final-close
rules. Revocation interrupts a blocking accept through the existing worker liveness check.

Listener bindings and right bit 29 are additive. Existing connected sockets still return `INVAL`
from `sock_accept`, and non-socket results stay unchanged. This additive socket contract did not require an interface increase under the bump
rule below. Existing socket calls retain their behavior; no old-shape fallback or version negotiation
is added. bun-wasm's separate `preview1Launcher` must adopt this connection payload and keep its
connector on the responsive page. That consumer handoff and a real outside line/echo exchange
are separate release gates. The scripted SSLRequest fixture proves bytes only, not a Postgres
query.

## Compatibility

Consumers pin the exact runtime build in their dependency and lockfile. Host compatibility is a separate package-metadata check, not a comparison of package versions or build identities.

The native-return execution-observation contract requires `waffleHostInterface` 2.
The 88-byte length-checked extended filestat cutover (`fd_filestat_ext`, `path_filestat_ext`,
removing the 80-byte `*_get_ext` imports) and `path_access` require `waffleHostInterface` 5.
Replacing `runtime_proc.{access_start,access_take,access_cancel}` and poll kind 5 with
synchronous `runtime_proc.exec_access` requires `waffleHostInterface` 6.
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
A new format of packed programs (`PACK_VERSION` in `kernel/worker/packed.ts`) requires a new
`waffleHostInterface` too, because a runtime runs only its own.

Runtime instances that share memory must be the same build. A host page and a worker bundled
with its own copy of `@waffle-os/runtime` (for example a prebundled shell worker) exchange pipe
buffers directly. Each pipe buffer carries a layout version, and attaching one from a different
layout throws an error that names both versions. There is no negotiation or downgrade path: use
the same `@waffle-os/runtime` version for the host and every bundled worker. Runtime builds from
before layout version 2 cannot detect a newer buffer.

Installable Waffle packages also carry a positive safe integer named `waffleHostInterface` in
their `package.json`. The runtime package provides the integer, and every family requires one. A
family is released only against a runtime whose integer equals its own. Program release scripts in
`waffle-computer/build-recipes` (and the shared manifest checker in
`packages/waffle/tooling/host-interface.ts`) refuse missing, malformed, non-positive, non-safe and
mismatched values, so every published `waffle-program-release/5` catalog records the
`runtime.waffleHostInterface` integer of the runtime it was qualified with.

The runtime does not read the integer when it loads a family. A consumer can load any published
family release (or, in historical npm packaging, any family with a wildcard runtime peer) beside any
runtime. At load time the runtime checks each guest's imports by name instead: an import it does not
provide refuses the guest before instantiation with `unsupported import`. For an installed family that check is by
name only, so an import that keeps its name but changes its signature or meaning is not caught at
load time; only the release-time integer check guards against it. Raw Wasm spawned from the
filesystem also has its import signatures checked for the default namespaces. Install families from
a release qualified against the runtime you pin.

The integer covers the guest imports and public family modules that a family can observe. This
includes Preview 1, `runtime_fs`, `runtime_proc`, `runtime_shm`, the filesystem, process, and
memory-group services behind them, the loopback network, and the public program, search, and adapter entries of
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
only, without asserting a compatibility range; published `waffle-program-release/5` catalogs from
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
`path_symlink`, `path_readlink`, and `fd_readdir`) and `runtime_fs` pathname, mode, and watch
calls (`path_open_cooperative`, `path_permissions_get`, `path_filestat_set_mode`, `path_realpath`,
`path_probe`, `watch_read`, and `watch_next`) operate on lossless POSIX byte sequences.

- Any non-empty sequence of non-NUL bytes is a valid pathname or symlink target, with `/` (`0x2f`)
  as the only component separator.
- Persistent workspace volumes store symlink targets of up to 3,840 bytes. A longer target fails
  with `ENAMETOOLONG` (37) before the directory changes.
- Non-UTF-8 bytes round-trip through directory listings, `path_readlink`, `path_realpath`, and
  watch records without replacement by `U+FFFD`. Raw bytes such as `0x80` and `0x81` stay distinct
  from each other and from literal UTF-8 `0xef 0xbf 0xbd`.
- Host and workspace APIs use one canonical string codec (valid UTF-8 plus low-surrogate byte
  escapes for invalid bytes) and reject alternate spellings of the same byte sequence with
  `EINVAL` (28). This covers the page filesystem's path arguments and the names it returns:
  `lookup()` children, `listFiles()`, `stat()` and `resolvePath()` results, symlink targets, and
  watch event names. Raw `0xff` is `"\uDCFF"`, distinct from a literal `"\uFFFD"`, and a leading
  `U+FEFF` stays part of the name, so every listed key looks up the entry it came from.
- Process JSON (`spawn` and `exec`), and executable lookup or access queries
  (`runtime_proc.exec_access`) remain strict UTF-8.

## Inode permission query

`runtime_fs.path_permissions_get(dirfd: u32, path_ptr: u32, path_len: u32, flags: u32, out_ptr: u32) -> i32`
returns zero or a positive WASI errno. The WASI adapter supplies the namespace without activating
process services. It checks the directory descriptor's `PATH_FILESTAT_GET` right, resolves the
relative byte pathname from that capability, and checks ancestor search permissions. The path
must be nonempty and contain no NUL byte. `flags` uses the same final-symlink rules as
`path_filestat_get`. Bit 0, `LOOKUPFLAGS_SYMLINK_FOLLOW`, follows a final symbolic link. Zero
leaves a final link alone unless the path ends in `/`, which demands a directory. Any other
flag bit returns `ENOTSUP`, errno 58.

Success writes exactly 16 bytes, four little-endian u32 words:

| Offset | Field           | Meaning                               |
| -----: | --------------- | ------------------------------------- |
|      0 | mode            | Actual stored inode mode              |
|      4 | modeSupported   | Bits with defined mode semantics      |
|      8 | access          | Access bits reported by the adapter   |
|     12 | accessSupported | Access bits the filesystem can answer |

Access bits are read 4, write 2 and search-or-execute 1. Supported clear bits deny access;
unsupported bits are unknown. Regular files support read/write, not registry execution.
Directories support read/write/search. The VFS adapter derives `access` from the
owner mode bits. For a check against the caller's identity and mount policy, use
[`path_access`](#libc-profile-imports). See [inode policy](permissions.md).

Missing paths return `ENOENT`, errno 44; denied ancestor search returns `EACCES`, errno 2.
A target with no read/write grants still has queryable metadata and returns zero with clear
access bits. Missing descriptor rights return `ENOTCAPABLE`, errno 76, not inode denial.
Unsupported adapter metadata returns `ENOTSUP`, errno 58. Invalid pointers return `EFAULT`,
errno 21. Errors leave the output unchanged. This import does not extend or reinterpret the
standard 64-byte Preview1 filestat record, perform open-based inference, or fetch payloads.

## Inode mode mutation

The browser Waffle WASI adapter exposes two `runtime_fs` imports for changing regular-file and
directory permission modes. Both return zero on success or a positive WASI errno on failure.

```text
runtime_fs.path_filestat_set_mode(dirfd: u32, path_ptr: u32, path_len: u32, lookupflags: u32, mode: u32) -> i32
runtime_fs.fd_filestat_set_mode(fd: u32, mode: u32) -> i32
```

Two extended 64-bit descriptor rights gate these imports independently of timestamp, stat, and
data access rights.

| Right                          | Mask            | Gates                               |
| ------------------------------ | --------------- | ----------------------------------- |
| `RIGHT_FD_FILESTAT_SET_MODE`   | `0x1_0000_0000` | `runtime_fs.fd_filestat_set_mode`   |
| `RIGHT_PATH_FILESTAT_SET_MODE` | `0x2_0000_0000` | `runtime_fs.path_filestat_set_mode` |

Normal preopened directories start with both rights in their base and inheriting masks.
Callers receive a mode right through `path_open` when they request that bit and the parent
directory's inheriting rights include it. `fd_fdstat_set_rights` can remove either bit.

Both imports update the target inode's mode and `ctime`. Changes apply to the inode shared by
hard links and open descriptors, including retained unlinked files. Files and directories accept
all mode bits within `07777`, as on Linux. On a writable mount, only the inode owner or root can change its
mode, even when the inode denies writes. See [inode policy](permissions.md).

`path_filestat_set_mode` accepts only `LOOKUPFLAGS_SYMLINK_FOLLOW` in bit 0. Setting it follows
a final symbolic link. Zero leaves a final link unfollowed unless the path ends in `/`, which
requires a directory. Pathnames must be nonempty and free of NUL bytes; non-UTF-8 bytes are
preserved as raw POSIX bytes. Traversal
checks ancestor search permissions and follows the adapter's [symbolic link rules](#symbolic-links).

A missing descriptor right returns `ENOTCAPABLE`, errno 76. A pathname span outside guest memory
returns `EFAULT`, errno 21. An invalid pathname returns `EINVAL`, errno 28. Unknown flag bits,
an unfollowed final symlink, a target of an unsupported kind, or a filesystem adapter without mode
mutation support returns `ENOTSUP`, errno 58.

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
runtime_fs.memfd_create(name_ptr: u32, name_len: u32, flags: u32, out_fd_ptr: u32) -> errno
runtime_fs.fd_get_seals(fd: u32, out_seals_ptr: u32) -> errno
runtime_fs.fd_add_seals(fd: u32, seals: u32) -> errno
runtime_fs.mmap_shared_attach(fd: u32, addr: u32, length: u32, offset: u64, out_id_ptr: u32) -> errno
runtime_fs.mmap_shared_detach(mapping_id: u32) -> errno
```

The five `sem_*` imports are in [Named semaphores](#named-semaphores).

`nprocessors` writes the kernel's CPU count as a little-endian u32. The kernel reports the host's
`navigator.hardwareConcurrency`, from one to sixteen processors: half the per-process limit of 32
secondary pthreads, regardless of current occupancy. Both
`sysconf(_SC_NPROCESSORS_ONLN)` and `sysconf(_SC_NPROCESSORS_CONF)` use this count.
The [memory group's](#memory-group-imports) `runtime_shm.parallelism` is a separate
scheduling hint. Changing it leaves the kernel's CPU count alone.
`uname_release` writes the UTF-8 release followed by a NUL. It returns `ERANGE` if
the buffer cannot hold both. Each call checks its entire output span first and returns
`EFAULT` for a span outside guest memory. Errors leave the output untouched.

Both imports use the filesystem kernel's `SYSTEM_INFO` request with the identity query (0),
which returns the count in the result word and the release bytes without a terminator
in the payload. These values also supply [procfs](vfs.md#proc). The requests need
no directory preopen or mounted procfs. `sysinfo` uses the same request with the load query
(1); see [filesystem and system statistics](#filesystem-and-system-statistics).

The filesystem kernel keeps one live umask per process. `umask` replaces it with `mask & 0777`
and writes the previous mask as a u32 at `previous_ptr`. Every thread of the process shares the
mask. A spawned child starts with its parent's mask at the moment of the spawn, and exec keeps
it, including after a failed exec. A root process starts with `022`.

`path_open_mode` and `path_create_directory_mode` are Preview 1's `path_open` and
`path_create_directory` with a requested mode. The kernel sets the new inode's mode in the same
operation, so no observer sees another mode and no second call needs the set-mode right:

- the permission bits are `mode & 0777 & ~umask`;
- a file never gets set-user-ID, set-group-ID or sticky bits from the request;
- a directory keeps a requested sticky bit, and gets set-group-ID only when its parent has it,
  together with the parent's group.

`path_open_mode` accepts four private oflags bits above Preview 1's.

- `O_NOCTTY` (16) prevents acquisition of a controlling terminal.
- Write intent (32) identifies `O_WRONLY` or `O_RDWR` because Preview 1 rights carry no access mode.
  An existing directory opened with write intent fails `EISDIR` in the same lookup.
- Close-on-exec (64) installs the new descriptor with `FD_CLOEXEC`, including on read-only opens.
  Reopening a descriptor alias sets the flag on the new binding independently of the source.
- `O_PATH` (128) opens a [path-only descriptor](#path-only-descriptors).

Plain `path_open` and `path_open_cooperative` refuse the write-intent and close-on-exec bits with
`EINVAL`. On every open call, `O_CREAT` together with `O_DIRECTORY` fails
`EINVAL` (28) before any lookup, as Linux's `build_open_flags` does since 6.4. An existing directory
opened with `O_CREAT` fails `EISDIR`, and with `O_EXCL` `EEXIST`, as Linux's `do_open` does.
Both refusals also apply to a directory reached through a descriptor's name, such as `/dev/fd/N`.

An existing file keeps its mode. A creation through a dangling final symbolic link gives the
target the requested mode. The open that creates a file gets the access it asked for whatever the
new mode is; the kernel's one open decides whether it created the file, so an entry that appears
or disappears during the call is either opened as an existing file or replaced by the caller's.

`path_mkfifo` is POSIX `mkfifo`: it creates a FIFO at a relative pathname from `dirfd`, which
must hold `RIGHT_PATH_CREATE_FILE`, with permission bits `mode & 0777 & ~umask`. Set-user-ID,
set-group-ID and sticky bits in the request are dropped, and `chmod` can set them later. It reports
errors in Linux's order: a walk error, then `EEXIST` for any existing entry (a dangling symbolic
link included, never followed), then `ENOENT` for a trailing slash, then `EROFS` for a read-only
mount, then `EACCES` without write and search permission on the parent. `path_open` opens a
FIFO as POSIX does, after the `EEXIST` of `O_CREAT | O_EXCL` and the `ENOTDIR` of `O_DIRECTORY`:
read-only and write-only opens wait for the other side, `O_WRONLY | O_NONBLOCK` with no reader
fails with `ENXIO`, and `O_RDWR` never waits (see [the filesystem kernel](vfs.md)). A handled
signal ends a waiting open with `EINTR`, or restarts it when the first handler that runs is
`SA_RESTART`, and a job stop stops the process while its open waits. Exec, spawn and fork carry the end by its kernel
slot, as one open file description. The descriptor is a pipe end: `fd_filestat_get` reports the
FIFO's inode, and seeking fails with `ESPIPE`. Its `O_NONBLOCK` belongs to the open file
description, as on Linux: `fd_fdstat_set_flags` on one descriptor changes it for every duplicate.
Only `path_open` and spawn file actions can open a FIFO by name. Making the backing pipe
requires a page that serves pipes. Other open paths return `ENOTSUP`. As on Linux, `O_TRUNC` does not
truncate a FIFO, and truncating one by name fails with `EINVAL` before any permission check,
without opening it. A read-only mount never refuses a FIFO open with `EROFS`, because, as on
Linux, it refuses writes to files, directories and links only.

`path_truncate` is POSIX `truncate`: it sets the size of the file a relative pathname from `dirfd`
names, following a final symbolic link, without opening it. `dirfd` must hold
`RIGHT_PATH_FILESTAT_SET_SIZE`. A size of 2^63 or more, a negative `off_t`, fails `EINVAL` before
the name is looked up, as in Linux's `do_sys_truncate`; wasi-libc's `truncate` already refuses a
negative length. As Linux's `vfs_truncate`, a directory fails `EISDIR` and any other non-regular
file `EINVAL`. The kernel then decides the rest in Linux's order: a read-only mount fails
`EROFS`, a missing write permission `EACCES`, and a size above the largest file `EFBIG`. The name
is looked up as an open looks it up, descriptor and device names first: `/dev/fd/N`,
`/proc/self/fd/N` and `/dev/stdin`, `/dev/stdout` and `/dev/stderr` name the inode behind
descriptor N, checked against that inode's permission rather than the descriptor's access mode;
`/dev/null` and a terminal fail `EINVAL`, and a synthetic `/etc` file `EACCES`. No descriptor is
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
| 0      | filestat | The Preview 1 record                                                                                                                                                                                      |
| 64     | flags    | Bit 0: `mode` is set. Bit 1: `uid` and `gid` are set. Bit 2: `blocks` is set. Bit 3: a FIFO. Bit 4: `rdev` is set                                                                                         |
| 68     | mode     | Permission, set-id and sticky bits (`07777`)                                                                                                                                                              |
| 72     | uid      | The inode's owner                                                                                                                                                                                         |
| 76     | gid      | The inode's group                                                                                                                                                                                         |
| 80     | blocks   | 512-byte blocks in those 4096-byte pages of a regular file that are there, else 0. A hole has none, but may count while only the disk knows of it. The core in TypeScript counts all pages up to the size |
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
link; any other bit returns `EINVAL`. `dirfd` must hold `RIGHT_PATH_FILESTAT_GET`. A followed
descriptor name such as `/proc/self/fd/N` or `/dev/fd/N` reports what `fd_statfs` reports for
descriptor N. A lazily provided path is materialized before the kernel answers, as for
`path_filestat_ext`.

`fd_statfs` requires `RIGHT_FD_FILESTAT_GET`. A file or directory reports its filesystem as
`path_statfs` does. A descriptor with no inode reports the pseudo filesystem Linux gives its kind,
with zero counts: a pipe `PIPEFS_MAGIC` (`0x50495045`), a
socket `SOCKFS_MAGIC` (`0x534f434b`), and an event, timer, signal or epoll descriptor
`ANON_INODE_FS_MAGIC` (`0x09041934`). A FIFO opened by name reports the filesystem that holds the
FIFO. An open terminal, of either side, reports `DEVPTS_SUPER_MAGIC` (`0x1cd1`) with zero counts. The
null device reports `/dev`.

`sysinfo` is Linux's `sysinfo(2)`. It writes Linux's 32-bit `struct sysinfo`, 64 little-endian
bytes, and requires `buf_len == 64`, with the same `EINVAL` and `EFAULT` rules. It reads the
sources `/proc/uptime`, `/proc/loadavg` and `/proc/meminfo` read, through the filesystem kernel's
`SYSTEM_INFO` request with the load query (1), so it needs no mounted procfs.

| Offset | Field      | Meaning                                                                    |
| ------ | ---------- | -------------------------------------------------------------------------- |
| 0      | `uptime`   | Seconds since boot, a partial second rounded up                            |
| 4      | `loads`    | Three u32 load averages, 1, 5 and 15 minutes, with 16 fraction bits        |
| 16     | `totalram` | `MemTotal`, in `mem_unit` units                                            |
| 20     | `freeram`  | `MemFree`, in `mem_unit` units                                             |
| 40     | `procs`    | u16 task count, the low 16 bits of `/proc/loadavg`'s                       |
| 52     | `mem_unit` | 1 when the memory totals fit in a u32 byte count, otherwise 4096 or more   |
| other  |            | Zero: shared, buffer, swap and high memory, padding and the reserved bytes |

As in Linux's `do_sysinfo`, memory is counted in whole 4096-byte pages: with `mem_unit` 1 the
words hold the pages' bytes, and with `mem_unit` 4096 they hold pages. From 16 TiB, where a page
count no longer fits in a u32 and Linux's words wrap, `mem_unit` doubles until both words fit.

### Path-only descriptors

A `path_open_mode` open with `O_PATH` (128) names an inode without opening it, as Linux's
`O_PATH` does. Only `O_DIRECTORY`, the lookup's `SYMLINK_FOLLOW` flag and close-on-exec keep
their meaning; `O_CREAT`, `O_EXCL`, `O_TRUNC`, write intent, `O_NOCTTY`, `fdflags` and `mode`
are ignored before any other flag check, so `O_PATH | O_CREAT | O_DIRECTORY` is valid. The kernel
resolves the name in one walk with the ordinary [descriptor path rules](#descriptor-path-behaviour)
for directories (search permission on each ancestor, `..` at a rooted root stays there) and
checks no permission on the inode itself, so a mode-`0000` file opens. It opens no driver: a FIFO
does not wait for a partner, `/dev/ptmx` allocates no terminal, a device, terminal or socket is
not opened, and nothing is truncated. The guest's virtual names (`/dev/null`, terminal devices,
the synthetic `/etc` files and descriptor names such as `/dev/fd/N`) are not consulted. Without
`SYMLINK_FOLLOW`, a final symbolic link gives a descriptor for the link itself. `O_DIRECTORY` on
anything but a directory fails `ENOTDIR` (54).

The descriptor holds the path rights and `FD_FILESTAT_GET` that fit the directory's inheriting
rights, and no read, write or readdir right. A path-only directory keeps the requested inheriting
rights, so an open through it can still grant read or write access to a file beneath it.
`fd_fdstat_get` reports the named inode's filetype, no flags and those rights, which libc reports
as `O_PATH` from `F_GETFL`. The filetype is the one the kernel reported when the descriptor was
bound, so `fd_fdstat_get` needs no right and still answers after `fd_fdstat_set_rights` drops
them all. `runtime_proc.fd_kind` reports `0`.

A path-only descriptor answers:

- `fd_close`, `fd_dup`, `fd_renumber`, `fd_cloexec`, `fd_fdstat_get` and
  `fd_fdstat_set_rights`, which only narrows;
- `fd_filestat_get` and `fd_filestat_ext`, which describe the named inode;
- `fd_statfs`, which reports the filesystem that holds the named inode;
- use as the directory of every `*at` call when it names a directory, descriptor names such as
  `dev/fd/N` and the synthetic `/etc` files beneath it included;
- `fchdir`, which checks search permission when it runs;
- `path_readlink` with an empty path, which reads the link a descriptor opened without
  `SYMLINK_FOLLOW` names; any other descriptor answers `ENOENT` (44), as on Linux.

Every other descriptor call returns `EBADF` (8) before its rights are checked, so `ENOTCAPABLE`
never appears: reads, writes, seeks, `fd_fdstat_set_flags`, truncation, mode and time changes,
seals, `mmap`, locks, `runtime_net` socket calls (not `ENOTSOCK`), `runtime_proc.tty_ioctl` (not
`ENOTTY`), the event descriptors and `epoll_ctl`. `poll_oneoff` reports the descriptor's
subscription with `EBADF`, which libc's `poll` reports as `POLLNVAL`. Opening a path-only
descriptor's name, such as `/dev/fd/N`, fails `ENXIO` (60): Linux opens the inode again there,
which needs the kernel to reopen by descriptor.

The descriptor survives `dup`, `fork`, exec (subject to close-on-exec), sibling threads and spawn
bindings like every other kind, and the receiver learns from the kernel which kind of inode it
names. A spawn file action opens path-only when its `oflags` carry libc's `O_PATH`, which shares
`O_SEARCH`'s bit, or `O_EXEC`, and keeps only `O_DIRECTORY`, `O_NOFOLLOW` and `O_CLOEXEC`.

### File identity

The Preview 1 record's `dev` names the filesystem that holds the inode, and `ino` the inode
within it, so two names are the same file only when both match, as on Linux. Every device number
is on major 0, as Linux numbers the filesystems it makes up itself:

| `dev` | Filesystem                                                                                                                        |
| ----- | --------------------------------------------------------------------------------------------------------------------------------- |
| 0:1   | The files the runtime answers itself: the synthetic `/etc` files and `/dev/null` with no filesystem entry                         |
| 0:2   | devfs, however often it is mounted, as Linux's devtmpfs is one filesystem                                                         |
| 0:3 … | Each other filesystem instance in the order it is created: the root store, each tmpfs mount such as `/tmp` and `/run`, and procfs |

Every filesystem numbers its inodes from its own root, so the mount roots share inode 1 and
differ in `dev`. A device has no inode of its own: its devfs node is the inode both a stat of the
name and an fstat of an open descriptor report, so `fd_filestat_get` of `/dev/null`, `/dev/ptmx`,
`/dev/tty` or `/dev/pts/N` agrees with `path_filestat_get` of the name. Pipes and sockets report
device 0, which no filesystem takes, so they never match a file. Linux instead gives them nonzero
devices on its own pipe and socket filesystems. Each pipe and socket has its own non-zero `ino`,
which both ends of a pipe share and its `pipe:[N]` or `socket:[N]` link text names.

Every devfs device, such as `/dev/null`, `/dev/zero`, `/dev/urandom` or a terminal, reports
filetype 2 (`CHARACTER_DEVICE`) in `fd_fdstat_get`, `fd_filestat_get`, `path_filestat_get` and its
directory entry. Duplicates, sibling threads and processes that inherit the descriptor see the same
type. The device type alone does not make a descriptor a terminal.

With the required rights, `fd_seek` and `fd_tell` on `/dev/null`, `/dev/zero` and `/dev/full`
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

The page's own stdio terminal has no pseudo-terminal behind it, so it reports the console's
number, as a program writing to a Linux console sees.

`path_access` checks effective permissions (`F_OK` 0, `X_OK` 1, `W_OK` 2, `R_OK` 4) on a relative
pathname from `dirfd` in one VFS call. `dirfd` must be an open directory with
`RIGHT_PATH_FILESTAT_GET`; `amode` outside `0..7` or `lookupflags` outside `0..1` returns `EINVAL`.
When the underlying filesystem does not implement `access`, `path_access` returns `ENOSYS`.
Inside VFS, `F_OK` verifies existence and ancestor search permissions, and `R_OK`/`W_OK`/`X_OK`
check the target inode's mode bits and resolved mount flags (`W_OK` on a read-only mount returns
`EROFS`). Only when VFS returns `ENOENT` or `EACCES` does the adapter ask the lookup `path_open`
uses: a synthetic `/etc` file allows `F_OK`/`R_OK` (`W_OK` returns `EROFS`, `X_OK` returns
`EACCES`), and descriptor names and `/dev/null` answer as
[descriptor path behaviour](#descriptor-path-behaviour) says. On success, `dirfd`'s
inheriting rights are checked (`RIGHT_FD_READDIR` for directories and `RIGHT_FD_READ` for
non-directories on `R_OK`, `RIGHT_FD_WRITE` on `W_OK`, returning `EACCES` when absent). Because
VFS runs before inheriting-rights attenuation, a read-only mount still reports `EROFS` even when
`RIGHT_FD_WRITE` is absent.

`cwd_route` returns an immutable image constant. Waffle's libc no longer imports it: a program with
`waffle-process.o` always leaves its paths to the kernel, as answer `1` describes. Programs that were
built with an older libc import this function at most once. Both source and
rewritten programs must use the function signature above. A global, duplicate or other signature
fails admission. Libc traps on any other answer.

- `0` (`PREOPENS`) selects real preopen descriptors. Scoped Waffle commands and stock Node
  read the host name until the first successful local `chdir`. Libc then owns the name. It selects
  the longest whole-component guest prefix and never retries a shorter grant on denial.
  Libc removes a prefix when it closes or overwrites its descriptor. Renumber moves the prefix.
- `1` (`KERNEL`) passes the original path with `dirfd = 0xfffffffe` (`AT_FDCWD`, signed `-2`).
  Relative names start at the retained working directory. Renaming it preserves its identity.
  Removing it makes `getcwd` return `ENOENT`. Absolute names start at the filesystem root.
  Only this route accepts a leading slash with `AT_FDCWD`. An explicit descriptor or an
  unprofiled image gets `EPERM` even for device names such as `/dev/null`.

The filesystem context records the root rights at admission. Narrowing the slash preopen
also narrows that grant, even after renumbering. Closing it or overwriting its number leaves
the grant intact. A different directory advertised as the slash preopen fails the identity check.
Threads share the grant. Fork makes an independent copy. No extra root descriptor stays open.

Waffle checks every live slash preopen after final placement. Duplicate slots or unknown identity
fail admission. Only a directory backed by the filesystem root and a complete cwd adapter qualify
for kernel routing. Threads and fork children inherit the decision. Exec makes a new decision
for the successor. Rollback preserves the old one. Neither the route nor the name grants access.
Raw replacement of a numeric fd cached by libc can change what that fd names.

On stock Node, only `--dir` grants a directory. `--cwd` must be absolute, well formed and NUL-free.
Omission selects `/`. The host leaves `PWD` untouched. A Wasm start section can perform internal
work and call only `cwd_route`. Another import rejects launch even when the guest catches the
exception. Constructors run with memory and Preview 1 bound.

The stock host returns `-ENOSYS` from `runtime_proc.clock_nanosleep` so libc polls Preview 1.
For one absolute clock subscription the adapter reads the selected clock through `clock_time_get`,
subtracts it from the deadline and asks Node to wait for the remaining duration. It restores
the guest subscription on return. This keeps an absolute monotonic deadline from being treated
as an interval since zero.

`getcwd` checks both spans before writing. Out-of-bounds spans return `EFAULT` and overlap
returns `EINVAL`. The host writes the UTF-8 length as a little-endian u32 at `used_ptr`.
Insufficient capacity returns `ERANGE` without changing the path buffer. Success copies exactly
that many bytes with no terminator, including when memory grew since the last call.

On Waffle, `chdir` and `fchdir` require kernel routing and a process root grant with
`RIGHT_PATH_FILESTAT_GET` or return `ENOTCAPABLE`. First `fchdir` checks the supplied fd
for `EBADF` or `ENOTDIR` and checks its `RIGHT_PATH_FILESTAT_GET`. The stock host returns `ENOSYS` for host cwd changes.

### Anonymous memory files, seals and shared `MAP_SHARED` extents

- `runtime_fs.memfd_create(name_ptr, name_len, flags, out_fd_ptr) -> errno` creates an anonymous,
  unlinked tmpfs file charged to the filesystem's tmpfs budget and installs a fresh writable
  descriptor in the caller's table. `flags` accepts `MFD_CLOEXEC` (`0x0001`),
  `MFD_ALLOW_SEALING` (`0x0002`), `MFD_HUGETLB` (`0x0004`, returns `ENOSYS`),
  `MFD_NOEXEC_SEAL` (`0x0008`), and `MFD_EXEC` (`0x0010`). Unknown bits, combining `MFD_EXEC`
  with `MFD_NOEXEC_SEAL`, `name_len > 249`, or an embedded NUL byte in `name` return `EINVAL`;
  spans outside guest memory return `EFAULT`. The inode stores the raw non-NUL name bytes
  (including empty names, non-UTF-8 bytes, and leading UTF-8 BOMs), and `/proc/<pid>/fd/N`
  renders `"/memfd:<name> (deleted)"` across `dup`, reopen via `/proc/self/fd/N`, and
  `SCM_RIGHTS` transfers. With `MFD_NOEXEC_SEAL`, the file starts with mode `0666` and
  `F_SEAL_EXEC` set (with `F_SEAL_SEAL` clear so further seals may be added). Otherwise it starts
  with mode `0777` and either no seals (`MFD_ALLOW_SEALING`) or `F_SEAL_SEAL`.
- `runtime_fs.fd_get_seals(fd, out_seals_ptr) -> errno` writes the file's `F_SEAL_*` bitmask as a
  little-endian u32, or returns `EINVAL` for non-sealable files and `EFAULT` for invalid spans.
- `runtime_fs.fd_add_seals(fd, seals) -> errno` adds `F_SEAL_SEAL` (`1`), `F_SEAL_SHRINK` (`2`),
  `F_SEAL_GROW` (`4`), `F_SEAL_WRITE` (`8`), `F_SEAL_FUTURE_WRITE` (`16`) or `F_SEAL_EXEC` (`32`).
  It returns `EINVAL` for non-sealable files or unknown bits, `EPERM` when the descriptor is not
  writable or `F_SEAL_SEAL` is already set, and `EBUSY` when adding `F_SEAL_WRITE` (explicitly or
  via `F_SEAL_EXEC` on an executable inode) while a writable `MAP_SHARED` mapping is active or a
  process has the file open as a [named semaphore](#named-semaphores).
  `F_SEAL_SHRINK` blocks shrinking truncates, `F_SEAL_GROW` blocks writes and truncates that
  increase file size, `F_SEAL_WRITE` blocks writes, truncates and new writable `MAP_SHARED`
  mappings, `F_SEAL_FUTURE_WRITE` blocks writes, truncates and new writable `MAP_SHARED` mappings
  while allowing already-active writable mappings to keep writing until detached, and
  `F_SEAL_EXEC` blocks `chmod`/`fchmod` changes to any `0111` execute mode bit (`EPERM`) while
  implicitly adding `F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE | F_SEAL_FUTURE_WRITE` when
  applied to an inode that still has any `0111` bit set.
- `RuntimeLocalListener.createMemfd(bytes, options?)` creates an immutable, read-only transfer
  handle backed by an anonymous memfd (named `options.name` or `"host"`), populates `bytes`,
  applies `F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE | F_SEAL_SEAL`, reopens the inode
  read-only at offset `0`, and closes the writable construction handle. The returned handle can
  be transferred over `SCM_RIGHTS` like `openFile` and is released on `release(handle)` or
  `listener.close()`.
- `runtime_fs.mmap_shared_attach(fd, addr, length, offset, out_id_ptr) -> errno` attaches a single
  active writable `MAP_SHARED` extent inside a shared-memory guest's linear memory (`env.memory`)
  to a regular tmpfs or memfd inode. `fd` must carry both read and write rights
  (`RIGHT_FD_READ | RIGHT_FD_WRITE`); descriptors missing either right (such as `O_RDONLY` or
  `O_WRONLY`) fail with `EACCES`. `offset` must be `0`, `length > 0`, and both `addr`
  and `length` must be 65,536-byte aligned within guest linear memory. It reserves tmpfs copy-out
  space before switching authority, copies existing file bytes into `addr` and zeroes any tail.
  Re-attaching from the same producer with `length >= old_length` performs atomic copy-on-grow
  (draining active pins, reserving old and new ranges concurrently, copying the live prefix and
  any tmpfs tail, marking the old id superseded, and leaving the old mapping untouched on failure).
  Concurrent independent aliases from another producer fail with `ENOTSUP`. A file that a process
  has open as a [named semaphore](#named-semaphores) fails with `EBUSY`.
- `runtime_fs.mmap_shared_detach(mapping_id) -> errno` retires a superseded handle without writing
  back, or fences new reads, drains pins, copies live bytes (`min(file_size, mapped_length)`) back
  into ordinary tmpfs and detaches the active extent. On the producer's last active unmap, or on
  producer retirement after its Workers stop, `waffle-fs` drops its `WebAssembly.Memory` reference
  and acknowledges detach to the page's shared-memory ledger.

## Threaded program imports

A program that imports `wasi.thread-spawn(i32) -> i32` and a shared `env.memory` runs as a
threaded process. Each thread is an image of that process: it maps the same shared memory and
links the same Preview 1, libc profile and `runtime_proc` imports as the main thread. A source
that imports `wasi.thread-spawn` more than once or with another signature, declares its own
memory, or exports `_start` or `wasi_thread_start(i32, i32)` with another signature fails with
`ENOEXEC`.

The ID returned by `wasi.thread-spawn` and passed to `wasi_thread_start` is local to
the current program image. It can equal another task's public ID. Use
`runtime_proc.thread_id()` to find the calling task in `/proc`, and
`runtime_proc.thread_id_of(local)` to find another thread of the same image.

In a process row a spawned thread has its own [signal mask](#signal-mask), which starts as its
creator's and changes only what the thread itself reports and passes on to the threads and
children it creates, and its own pending set. Another thread of the process sends it a signal
with [`thread_kill`](#process-identity-import). A process-directed signal with a handler reaches
it when the main thread blocks the signal and it does not. Its `claim_signal` takes those
signals, its `sigsuspend` and `pause` wait until it runs a handler, and its `sigtimedwait` waits
for a signal sent to it or to the process. In an own-memory member it keeps the member's fixed
mask, and its `claim_signal`, `sigsuspend` and `sigtimedwait` return `-28` (`EINVAL`). Its
raise of a catchable signal is discarded, except that
`SIGTSTP`, `SIGTTIN`, `SIGTTOU` and `SIGCONT` act on the whole process. A write to a pipe with no
reader returns `EPIPE` without raising `SIGPIPE`, whatever the thread's mask holds.

### Thread limits

A process runs at most 32 secondary threads at once, and the page at most 64 thread images across
every process. A thread counts against its process until it announces its exit with
[`thread_exit`](#process-identity-import), or until the process owner retires it after
`wasi_thread_start` returns when it never announced. libc announces before it wakes
`pthread_join`, so a joiner's next `thread-spawn` always finds the joined thread's place free. A
spawn past the process limit returns `-EAGAIN` (`-6`) at once, as Linux's `pthread_create` does.

Linux takes a thread off its counts in `release_task`, just after the exiting thread's
`CLONE_CHILD_CLEARTID` wake, in the same exit path. Waffle's retirement crosses from the
thread's Worker through the page to the owner, so the announcement comes first instead. A
detached thread has no joiner: like on Linux, it holds its place until its exit reaches the
kernel, so a program that refills a full process from detached threads can see `-EAGAIN` until
then.

A Worker holds its place under the page limit and its charged memory until it exits, also while it
[waits for another thread](#the-next-thread-takes-the-worker). The thread's filesystem lane goes
back as soon as [the thread has ended](#when-a-thread-ends). An image is leaving once its stop
began, and for 1 second after its thread announced its exit, since the Worker stops just after the
announcement. A thread that announces and keeps running stops counting as leaving after that
second. A spawn that finds no room for its image, under the page limit or in the ledger, waits for
a leaving image to stop, in order. Its wait is at most 5 seconds from its first refusal, since a
stop can hang: when a stop frees room another spawn takes, it waits again only for what is left of
those 5 seconds. With no image leaving it stops an idle Worker and waits for that one, and with no
idle Worker either it returns `-EAGAIN` at once. A spawn still waiting when its process exits, is
killed or replaced by `exec`, or when the runtime is disposed, is refused with `-EAGAIN`. After an
`exec` the caller [ends instead](#process-image-replacement).

A pool that joins all its threads and starts as many again can briefly hold both sets of images: a
thread that starts before a joined one's Worker is idle gets a Worker of its own. On a runtime
whose budget does not cover both, the new spawns wait for Workers to stop instead of failing.

`Threads:` in `/proc/self/status` counts the threads that have neither announced their exit nor
retired.

### When a thread ends

A thread and its Worker end at two different moments. After `wasi_thread_start` returns, the
bootstrap finishes what it started for the thread and posts `thread-ended`. The page then frees
everything that was the thread's: its ids, its filesystem lane and that lane's pin, its sockets'
lane, its park registration and its place in the process owner. The bytes its Worker maps stay
charged, and the image keeps its place under the page limit, until the Worker's exit is proven.

Messages the thread counted on its attachment port may still arrive after that. Only the Worker's
stop waits for them and gives up on those that never came. The page closes the port, and only once
they all arrived or it gave up on them. The Worker never does: Firefox drops a message that carries
shared memory when its sender closes the port before the message was read.

The page waits at most 250 milliseconds for `thread-ended`. Without it the thread ends together
with its Worker, as it also does when the thread trapped, reported a cleanup failure, was stopped
by its process, or uses graphics. A miss concerns that thread only: the page waits for the next one
again. A Worker script of an embedder's own that imports Waffle's bootstrap sends the message
without further work.

#### The next thread takes the Worker

A Worker whose thread ended this way may stay, with no thread on it, and run the next thread the
same process image creates. That thread starts without loading a Worker and is otherwise like any
other: it gets its own instance, lanes, ports and thread id, the mask, name and cleared cancel
state a new thread gets, and a CPU clock that starts at zero. A Worker never runs threads of two
processes, and never survives its process image: an exit or an `exec` stops its idle Workers with
the rest. They use no [CPU time](#cpu-time), have no row in `/proc` and do not count toward
`RLIMIT_NPROC`.

- An image keeps as many idle Workers as the CPUs the kernel reports. On a page with a memory
  budget, such as an iPhone's, it keeps one.
- A Worker stops once the buffers of its threads, which its realm may still hold, would pass 16
  MiB, or 2 MiB on a page with a budget. The page expects the next thread to need as much as the
  process's largest one so far, but at most half the limit. When a larger thread raises that, idle
  Workers without room for it stop too. Only a thread that needs more than that can pass the
  limit. All of the buffers stay charged until the Worker exits. They are the buffers each thread
  started with and the ones it allocated, such as the rings of the pipes it made. A ring that
  another thread or process made does not count for a Worker that only uses it.
- A Worker that no thread took for 30 seconds stops. A page in the background may stop it later.
- An idle Worker keeps its place under the page limit. A thread launch that finds no place or no
  room in the ledger stops the one that was idle longest, of any process, and waits for it. A
  Preview 1 launch or `exec` refused synchronously for memory during admission can stop all idle
  Workers. If any stop or are already stopping, admission waits at most 5 seconds and retries
  once. Once the new program has been posted to its Worker, an asynchronous memory refusal
  returns `ENOMEM` without a retry. A `fork` refused for memory stops none and fails with `ENOMEM`.
- An error that surfaces in an idle Worker ends that Worker and is reported. It never reaches the
  process's next thread.

A Worker script of an embedder's own therefore gets more than one start message, and what its
JavaScript keeps in module scope lives on from one thread of a process to the next.

### Resource limits

`runtime_proc.prlimit(pid: i32, resource: i32, new_ptr: u32, old_ptr: u32) -> i32` is Linux's
`prlimit64` on the calling process. `new_ptr` and `old_ptr` each name a 16-byte little-endian
`struct rlimit64` (`cur: u64`, `max: u64`, `RLIM_INFINITY` is all ones) or are 0. With `new_ptr`
the call replaces the limit, and with `old_ptr` it writes the limit as it was before the call.
Both spans are checked before anything changes, so a refused or faulting call changes nothing.
It returns 0 or a negative errno:

- a `pid` that names no process, or is negative, is `-71` (`ESRCH`), checked before the resource;
- a `pid` of another live process is `-63` (`EPERM`). Linux lets a process with the same
  credentials change another's limits; Waffle has no use for that yet;
- a `resource` outside Linux's 0 to 15 is `-28` (`EINVAL`), as is a soft limit above its hard
  limit;
- raising a hard limit is `-63` (`EPERM`), since no Waffle process holds `CAP_SYS_RESOURCE`.
  Lowering one is allowed and cannot be undone, as on Linux.

| Resource             | Starts at (soft and hard)                                                                                                                              | Enforced                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| `RLIMIT_NOFILE` (7)  | 4096, the descriptor table's size; a hard limit above it is `EPERM`                                                                                    | yes                     |
| `RLIMIT_NPROC` (6)   | 33: the main thread and the 32 secondary threads of [Thread limits](#thread-limits)                                                                    | yes, per process        |
| `RLIMIT_STACK` (3)   | `RLIM_INFINITY`. libc does not read it: a program's stack is fixed when it is linked, so libc keeps this limit with the program, starting at that size | no; stored and reported |
| every other resource | `RLIM_INFINITY`                                                                                                                                        | no; stored and reported |

`RLIMIT_NOFILE` lives in the filesystem kernel beside the descriptor table it bounds. A new
descriptor, from `open`, `dup`, `pipe`, `socket` or any other call, takes the lowest free number
below the soft limit, and none free is `EMFILE`. `dup2` and `dup3` onto a number at or above it
are `EBADF`, and `fcntl(F_DUPFD)` from such a number is `EINVAL`. At a soft limit of 0 that
includes `F_DUPFD` from 0, while `dup` is `EMFILE`. Lowering the limit leaves descriptors above
it open and usable, and a child inherits them.

A `posix_spawn` file action's target is bounded the same way: `adddup2` or `addopen` at or above
the limit the child starts with fails the spawn with `EBADF`. The actions run in order, so an
earlier action's error comes first, and `addopen` reports a path it cannot open before its
target.

`RLIMIT_NPROC` counts the tasks of the calling process only, where Linux counts every task of
the user: a thread spawn that would make the process's main thread and secondary threads exceed
the soft limit returns `-EAGAIN` (`-6`) at once. It limits `pthread_create` only: `fork` and
`posix_spawn` start a process with a count of its own, so they never fail because of it, as they
can on Linux. The page-wide image limit still applies.

A child created by `spawn`, `posix_spawn` or `fork` starts with its parent's limits, and `exec`
keeps them. A fork of a threaded program takes every limit at one moment, while its other
threads are stopped. A child can change its limits between `fork` and `exec`, as a shell's
`(ulimit -c 0; exec program)` does: the new program keeps the change, and the parent never sees
it.

Linking without the Waffle process profile leaves `getrlimit`, `setrlimit` and `prlimit` in libc
returning `ENOSYS`.

## Canonical path query

`runtime_fs.path_realpath(dirfd: u32, path_ptr: u32, path_len: u32, buf_ptr: u32, buf_len: u32, used_ptr: u32) -> i32`
is `realpath(3)` in one filesystem request. Preview 1 has no such call, so a libc `realpath`
issues one `path_readlink` per path component, each a round trip to the filesystem worker. The
import returns zero or a positive WASI errno. The WASI adapter supplies it without activating
process services.

It checks the directory descriptor's `PATH_FILESTAT_GET` right and resolves the relative
pathname from that capability as `path_open` does. The pathname is its exact byte sequence,
including any leading `0xef 0xbb 0xbf` or non-UTF-8 bytes; an embedded NUL returns `EINVAL`,
errno 28. Resolution
follows every symbolic link, including the
final component, with the same 40-expansion limit. In the guest's root namespace (the root
preopen names the filesystem root) the result is an absolute path from the root, with `.`, `..`
and every link resolved, as Linux reports it. Otherwise lookups cannot leave the descriptor, and
the result is relative to it, `.` for the descriptor's directory itself.

Success writes the result's exact byte length to the u32 at `used_ptr` and the result bytes, with no
NUL terminator, to `buf_ptr`. A result longer than `buf_len` returns `ENOBUFS`, errno 42, with the
needed length at `used_ptr` and nothing written to the buffer, so the guest can retry with a
larger one. The result buffer and the four bytes at `used_ptr` must not overlap: overlapping
spans return `EINVAL` before any lookup or write.

Errors match `realpath(3)`: a missing component returns `ENOENT`, errno 44, a non-directory
component or a trailing slash after a non-directory returns `ENOTDIR`, errno 54, too many link
expansions return `ELOOP`, errno 32, and denied ancestor search returns `EACCES`, errno 2. An
absolute pathname outside the kernel route, an absolute path with an explicit dirfd, or an escape from a confined capability returns `EPERM`,
errno 63. A bad descriptor returns `EBADF`, errno 8, a descriptor that is not a directory returns
`ENOTDIR`, and a missing right returns `ENOTCAPABLE`, errno 76. Invalid pointers return
`EFAULT`, errno 21. The import never fetches file payloads.

## Path probe

`runtime_fs.path_probe(dirfd: u32, paths_ptr: u32, paths_len: u32, kind: u32, found_ptr: u32) -> i32`
finds the first of several pathnames that names a regular file or a directory, in one filesystem
request. Module resolvers probe many candidates for one specifier (`./x`, `./x.ts`, `./x.js`, ...,
and `node_modules/name` in every ancestor directory). Each `path_filestat_get` is a round trip to
the filesystem worker, and most candidates are misses. The import returns zero or a positive WASI
errno. The WASI adapter supplies it without activating process services.

`paths_ptr` and `paths_len` hold one to 64 pathnames, each followed by a NUL byte. Each pathname
is its exact byte sequence, including any leading `0xef 0xbb 0xbf` or non-UTF-8 bytes. `kind` 1 looks for a regular file and 2 for
a directory. Each pathname is looked up from `dirfd` as `path_filestat_get` with
`LOOKUPFLAGS_SYMLINK_FOLLOW` looks it up, so every link is followed, including the final one. The
lookups run in order, in one request, against one state of the tree, and stop at the first match.

Success writes the index of the first pathname that names a `kind` node to the u32 at
`found_ptr`, or `0xffffffff` when none does. A pathname that a stat could not resolve does not
match and is not an error: a missing component, `ENOTDIR`, `ELOOP`, a denied ancestor search, an
empty pathname and an escape from a confined capability all fail to match.
A kernel-routed batch may mix absolute names from the root with relative names from the same retained cwd.
Any other batch containing an absolute name returns `EPERM` before lookup. A symbolic link to the wanted kind matches; a dangling link does not.

One request keeps the filesystem from serving anyone else, so its work has a limit. The pathnames
and the targets of all links followed on them may hold 131,072 names, which is what 64 pathnames of
4,096 bytes can hold without links. A name looked up again, after a lazy path was fetched, counts
again, so a list without links can reach the limit too. The limit is checked before each pathname
but the first: the one that goes over it is still finished, and can match. If another one follows,
the call returns `ELOOP`, errno 32, and says nothing about a match. Probing the pathnames one at a
time, in order, still gives the answer. Those are separate requests, so the tree can change between
them.

A list that is empty, does not end in a NUL, or holds more than 64
pathnames returns `EINVAL`, errno 28, as does any other `kind`, before any lookup or write. The
call checks the directory descriptor's `PATH_FILESTAT_GET` right: a bad descriptor returns
`EBADF`, errno 8, a descriptor that is not a directory returns `ENOTDIR`, errno 54, and a missing
right returns `ENOTCAPABLE`, errno 76. Invalid pointers return `EFAULT`, errno 21. Errors leave
`found_ptr` unchanged. The import never fetches file payloads.

## Guest filesystem watches

A synchronous guest reads committed watch events through five `runtime_fs` imports. The WASI
adapter supplies them without activating process services. Opening a watch needs a filesystem that
offers watches (`FileSystem.watches`, which `FilesystemClient` provides), or returns `ENOTSUP`,
errno 58. Open, read and close return a **positive WASI errno, 0 on success**; readiness returns
an i32 boolean. Arguments are unsigned i32.
Calls with output spans validate every span before any state changes (`EFAULT` 21), and reject
overlapping output spans (`EINVAL` 28) before draining or writing. Output is
little-endian. Ids are process-local positive u32 values, never reused within the process. They
are not descriptors: `fd_kind`, `dup`, `fd_close`, spawn bindings, `/dev/fd` and `poll` don't see
them.

```text
runtime_fs.watch_open(fd: u32, flags: u32, out_id_ptr: u32) -> errno
  fd     an open file or directory descriptor of the caller; the watch follows that node's identity
  flags  bit0 RECURSIVE (descendants of a directory; ignored for a file). Other bits: EINVAL 28
  out    u32 id

runtime_fs.watch_ready() -> i32
  1        at least one registered watch may return records, end or an error
  0        no registered watches, or every registered watch is idle

runtime_fs.watch_read(id: u32, buf_ptr: u32, buf_len: u32, out_len_ptr: u32) -> errno
  0        out_len > 0: that many bytes of whole records written
           out_len = 0: end of stream (the overflow record was already returned). Close the id
  6        EAGAIN: open, nothing pending. Nothing written. No service round trip if the
           filesystem counter hasn't moved since the last service drain
  42       ENOBUFS: the first pending record doesn't fit; out_len = its size; nothing consumed
  8        EBADF: unknown or closed id
  11       ECANCELED: the filesystem connection was revoked (the id stays closable)

runtime_fs.watch_next(out_id_ptr: u32, buf_ptr: u32, buf_len: u32, out_len_ptr: u32) -> errno
  0        out_id = ready watch id; out_len > 0: whole records written; out_len = 0: end of stream
  6        EAGAIN: no registered watch has pending records, end or an error. out_id = 0
  42       ENOBUFS: out_id = ready watch id; out_len = first record size; nothing consumed
  28       EINVAL: output spans overlap (out_id, out_len, and buf when buf_len > 0); nothing drained
  other    watch-scoped service error (e.g. EACCES 2, ECANCELED 11): out_id = affected watch id,
           out_len = 0; unscoped service error: out_id = 0; or EFAULT 21 when out of guest memory

runtime_fs.watch_close(id: u32) -> errno       0, or 8 for an unknown or already closed id
```

Record (stride = `8 + ((name_len + 3) & ~3)`, or `8` when the name is null):

```text
u8  type      1 change, 2 rename, 3 overflow (terminal)
u8  0
u16 0
u32 name_len  raw byte length; 0xffffffff = null (file watch, or overflow)
u8[name_len]  relative path bytes, '/'-separated, no NUL; zero padding to 4
```

Watch behavior and delivery are implemented by the VFS kernel and WASI adapter. Overflow reports lost events; consumers must refresh their view.
`watch_next` collects the watches with pending records in one kernel call, however many watches are
open. Records that don't fit one kernel reply arrive on later calls in order.

`watch_open` checks read permission on the node, plus search for a directory, once at
registration as `inotify_add_watch` does (`EACCES` 2), and refuses an unlinked node (`ENOENT` 44).
A directory watch names entries relative to the directory; an in-scope rename reports the old name
and then the new one, both as type 2. A file watch follows its node wherever it is linked, through
renames and unlinks, with a null name. An event identical to the newest unread one merges into it.
More than 128 unread events on one watch become a single overflow record, which ends that watch.
A registration that races its process's exit fails and leaves no subscription behind.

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
memory with the pipes of all programs, and a reader for whose next one there is no room loses it in the same way. In the core in
Rust so do those who are told last of a change that thousands of watches hear of, and an `IN_ONESHOT` watch that loses it stays
for the next one.

Whoever watches a named pipe hears of it when somebody opens or closes it, but not when somebody reads or writes there, unlike on
Linux.

A file that has lost its last name and is still open goes on telling the directory where it was, under that name, unless the
watch has `IN_EXCL_UNLINK`. The kernel knows the last 237 such names, and only those of files that were removed while somebody
watched. A watch that begins later hears nothing of them, unlike on Linux.

## Positioned reads and writes

`fd_pread` and `fd_pwrite` read and write at an offset without moving the descriptor's own. Their
checks run in Linux `pread64(2)`'s and `pwrite64(2)`'s order:

- A descriptor that is not open returns `EBADF` (`8`). A descriptor without `RIGHT_FD_READ` or
  `RIGHT_FD_WRITE` together with `RIGHT_FD_SEEK` returns `ENOTCAPABLE` (`76`). This is a WASI
  rights check with no Linux counterpart; a pipe never holds `RIGHT_FD_SEEK`.
- A negative offset returns `EINVAL` (`28`). The offset is a `u64` passed as an `i64`, so one of
  2^63 or more arrives negative and counts as negative.
- A directory returns `EISDIR` (`31`). A synthetic `/etc` file reads like a regular file and
  rejects writes with `EACCES` (`2`). The synthetic null stream supports positional I/O.
  Other streams return `ESPIPE` (`70`). Kernel-backed devices such as `/dev/full` support
  positional I/O through the file path.
- Offsets above 2^53−1 (`Number.MAX_SAFE_INTEGER`), the largest file offset the runtime holds,
  are past the end of any file. A read there returns 0 bytes, as Linux's read past `s_maxbytes`
  does. A write returns `EFBIG` (`22`), as `fd_allocate` and `fd_filestat_set_size` do for a size
  past the same bound.

At any supported offset, `fd_pread` on the synthetic null device returns zero bytes and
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
- Lock metadata (active flocks, byte-range segments, queued waiters, and unsettled replies) is
  bounded; requests exceeding the limit return `ENOLCK` (`46`) without mutating state. `LOCK_UN`,
  non-splitting `F_UNLCK` (including whole-range unlocks), and descriptor closes always succeed; a
  middle-range `F_UNLCK` that splits one locked range into two when at the byte-range cap returns
  `ENOLCK` (`46`) without mutating state, matching Linux `fcntl(2)`.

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
- `F_SETLK` / `F_SETLKW` (and their `F_OFD_*` variants) require `RIGHT_FD_READ` for `F_RDLCK` and
  `RIGHT_FD_WRITE` for `F_WRLCK` (`EBADF`, `8`, otherwise).
- A lock owner never conflicts with itself: overlapping edits split, replace and coalesce ranges.
- POSIX record locks are owned by the logical process: thread members (`processKind: "thread"`)
  share ownership with their process leader, and locks survive a successful `exec` for descriptors
  inherited into the replacement image (while descriptors closed on `exec` release the process's
  POSIX locks on their inodes).
- `F_GETLK` / `F_OFD_GETLK` require `type` to be `F_RDLCK` or `F_WRLCK` (`F_UNLCK` returns
  `EINVAL`, `28`), validate the 24-byte little-endian output span at `out_ptr` (`EFAULT`, `21`, if
  invalid), and write `{ u32 type, i32 pid, i64 start, i64 len }` (`type = F_UNLCK` when no
  conflict exists; `pid = -1` for conflicting OFD locks, and `pid = 0` for a POSIX lock held by
  a handle that runs for no process, such as a public file handle).
- Blocking waits (`F_SETLKW`, `F_OFD_SETLKW`, and `fd_flock` without `LOCK_NB`) wait outside the
  VFS kernel's mutation path so lock holders can unlock, close or exit without
  stalling. POSIX `F_SETLKW` checks the wait-for graph and returns `EDEADLK` (`16`) on cycles.
- Handled signals interrupt blocking waits with `EINTR` (`27`); fatal signals unwind through the
  process signal guard; filesystem revocation returns `ECANCELED` (`11`). Cancelled requests that
  race a lock grant roll back only their own operation's acquired/modified byte sub-intervals and
  wake the next waiter without undoing disjoint edits by another holder of the same OFD.
- Per POSIX, closing **any** file descriptor referring to an inode releases all process-scoped
  POSIX record locks held by that process on that inode while leaving `flock` and `F_OFD_*` locks
  on other open file descriptions intact. Session revocation or process exit releases every lock
  whose sole remaining live holder was that session (and releases POSIX locks only once the last
  live thread/session of that logical process exits). Locks follow the inode across `rename` and
  `unlink`.

## Named semaphores

A named semaphore is a tmpfs file whose first little-endian u32 is the count, as in musl and
glibc. Linux maps that file into each process and waits on it with a futex. Two Waffle processes
share no memory, so the filesystem kernel holds the count instead, as XNU and FreeBSD do, and each
operation on it is one step that no other process can divide. The imports return a positive WASI
errno, `0` on success, and `EFAULT` for an output pointer outside guest memory.

```text
runtime_fs.sem_attach(fd: u32, out_id_ptr: u32) -> errno
runtime_fs.sem_detach(id: u32) -> errno
runtime_fs.sem_wait(id: u32, mode: u32, deadline_ns: i64) -> errno
runtime_fs.sem_post(id: u32) -> errno
runtime_fs.sem_getvalue(id: u32, out_value_ptr: u32) -> errno
```

- `sem_attach` opens the file `fd` names as a semaphore and writes its id. The semaphore keeps the
  file, so `fd` can be closed and the file unlinked. Until the last detach no other file gets its
  inode number, so a program can tell from `st_dev` and `st_ino` that it already has the semaphore
  open. It returns `EACCES` unless `fd` is open for reading and writing, `EINVAL` for anything but a regular file of at least 16 bytes
  (`sizeof(sem_t)`), `ENOTSUP` for a file outside tmpfs, `EPERM` for a file sealed against writes,
  `EBUSY` while a shared mapping holds the file, and `EMFILE` when the process already has 4,096
  semaphores open.
- An id belongs to the process and all its threads. It is not a descriptor and is never used again
  in the process, so an id that is closed, invented or another process's returns `EINVAL`. `fork`
  copies the open semaphores with their ids. `exec` and `posix_spawn` start without any. They close
  when the process ends.
- `sem_detach` closes the id. A thread still waiting on it wakes with `EINVAL`.
- `sem_wait` takes one unit. Mode `0` returns `EAGAIN` when there is none, `1` waits for one, and
  `2` waits until `deadline_ns` on `CLOCK_REALTIME`, then returns `ETIMEDOUT`. The deadline is
  converted to the monotonic clock when the wait starts, so setting the clock later does not move
  it. A unit that is ready is taken even when the deadline has passed or a signal is pending.
- A handler that runs during mode `2` ends the wait with `EINTR`. In mode `1` the first handler
  that runs decides: the wait goes on only if that handler has `SA_RESTART`. A `pthread_cancel`
  ends the wait in both modes. A handler may post the semaphore its own thread waits on.
- `sem_post` adds one unit and wakes every waiter. One takes the unit and the others wait again, in
  no particular order. At `SEM_VALUE_MAX` (`0x7fffffff`) it returns `EOVERFLOW`. It works on a full
  filesystem: when a running program or another reader pins the file's old contents, the copy the
  post needs is charged beyond the tmpfs budget until that reader lets go.
- `sem_getvalue` writes the count as a little-endian u32.

Whoever may write the file may set its count, as on Linux, and such a write wakes nobody. Waiting,
posting and reading return `EINVAL` while the file is shorter than 16 bytes or holds a count above
`SEM_VALUE_MAX`.

## Kernel POSIX sockets (`runtime_net`)

Guests that import `runtime_net` or inherit a kernel socket descriptor receive a per-worker 68 KiB
shared lane (`NET_LANE_BYTES`) routed to the Page-owned
`KernelSocketRouter`. All 17 imports return a positive WASI errno (`0` = `SUCCESS`), validate guest
memory spans before side effects (`EFAULT`, `21`), reacquire guest `Memory` after blocking calls,
and check process liveness before returning:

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
`shutdown` `how` is `1` (`RD`), `2` (`WR`), or `3` (`RDWR`); send and receive flags are `MSG_PEEK`
(`1`), `MSG_WAITALL` (`2`), `MSG_TRUNC` (`0x20`, datagram receives only), `MSG_DONTWAIT` (`0x40`),
and `MSG_NOSIGNAL` (`0x4000`). Unsupported flags return `EOPNOTSUPP`. `AF_UNIX` datagram sockets
and `socketpair(AF_UNIX, SOCK_DGRAM)` return `EOPNOTSUPP`.

In the Rust core, `fstat` on a socket starts with mode `0777` and zero access, modification and
change times. Duplicates and inherited descriptors share changes made with `fchmod` and
`futimens`. A Unix socket path starts with the socket's mode filtered by the process umask.
Subsequent changes to the path and the socket are independent. An accepted socket gets its
own initial mode and times.

The message imports use the address and length rules of `sendto` and `recvfrom`.
`fds_ptr` addresses an array of little-endian u32 descriptors. Counts and capacities
are in descriptors. A successful receive writes the number delivered, including zero.
Only Unix streams carry rights. Each batch requires a data byte and accepts at most
253 regular files, pipe ends, and kernel event descriptors (`eventfd`, `timerfd`, `signalfd`,
`epoll`).
A short send attaches the batch once, to the first
byte written. The router reserves up to 1,024 descriptors per sender and 4,096 in
total before taking references. Exhaustion returns `ENOBUFS`.

Reads stop at a rights boundary. A receive returns fresh slots sharing the original
open descriptions and grants. `MSG_CMSG_CLOEXEC` (0x40000000) requests close-on-exec.
If the control array or descriptor table fills, `MSG_CTRUNC` (0x08) reports omitted
descriptors. A peek duplicates rights and leaves them queued. Plain reads discard
the rights attached to consumed bytes. A failed installation leaves the bytes queued.
After installation the bytes stay consumed even if a sibling replaces an output slot
before adoption. Blocking message calls follow the signal restart rules of send and recv.

`getsockopt(SOL_SOCKET, SO_PEERCRED)` (wire option 17) on connected Unix streams
returns a 12-byte little-endian record with signed pid, unsigned uid and unsigned gid.
Socket pairs capture the creator. Connections capture the connecting caller and the
listening identity. The option is read-only and unavailable on other sockets.

Datagram sockets (`DGRAM`) move one whole datagram per call:

- `sendto` sends to the wire address at `addr_ptr`, or to the connected peer when `addr_len` is
  `0`; `send` is `sendto` with no address. A datagram larger than 65,507 bytes of IPv4 traffic or
  65,527 of IPv6 traffic returns `EMSGSIZE` before anything is sent; a span over 65,527 bytes is
  refused before any of it is copied out of guest memory. A socket with no peer and no address
  returns `EDESTADDRREQ`. A zero-length datagram is a record.
- `recvfrom` takes the oldest record. `*out_len_ptr` is the bytes copied, or the record's full
  length when the input flags include `MSG_TRUNC`; `*out_flags_ptr` is `MSG_TRUNC` (`0x20`) when the
  record did not fit, whatever the input flags. The source address is written like an output
  address below. `MSG_PEEK` copies without taking the record. Every output span is checked before
  the record is taken. Receive staging never exceeds 65,527 bytes, however large the buffer or
  vectors. On a stream socket `recvfrom` is `recv` with no source (length `0`), and
  `sendto` ignores the address (TCP) or returns `EISCONN`/`EOPNOTSUPP` (`AF_UNIX`).
- `recv` takes one record too and honors input `MSG_TRUNC` the same way. A zero-capacity receive
  waits for a record and takes it; like every blocking receive it is interruptible, so a handled
  signal returns `EINTR`. A cancel observed before `connect`, `AF_UNSPEC`, a send or a receive
  takes effect leaves the socket unchanged.
- The first `sendto` or `connect` of an unbound socket binds the wildcard to an ephemeral port.
  Ports are exclusive across loopback aliases, wildcards, families and `IPV6_V6ONLY`
  (`SO_REUSEADDR` is accepted and shares nothing); the UDP port space is separate from TCP's.
- `connect` needs no listener. It sets the default destination and accepts only datagrams from
  that exact address and port; `getsockname` then reports the loopback address in the socket's
  family for a loopback peer and the wildcard for an external one. `connect` with the one-byte
  wire family `0` (`AF_UNSPEC`) drops the default destination and keeps the port and any external
  association; on a stream socket it returns `EAFNOSUPPORT`. A send to the connected peer, with
  no address or with any address naming that peer, that no socket receives leaves `ECONNREFUSED`
  pending for the next call and `SO_ERROR`. Sends to other destinations leave nothing pending.
- A receiver sees the loopback source in its own family: `127.0.0.1`, `::1`, or
  `::ffff:127.0.0.1` for IPv4 traffic to a dual-stack IPv6 socket. An `IPV6_V6ONLY` socket
  neither sends to nor hears IPv4.
- Destinations outside the loopback go through the calling process's `datagram` egress (see
  Outbound egress below); without one, `sendto` and `connect` return `ENETUNREACH`. Datagrams
  from external peers arrive with the peer's address, v4-mapped on a dual-stack IPv6 socket.
- A receive queue holds `SO_RCVBUF` bytes (default 212,992) and at most 256 records, each charged
  its payload plus a 24-byte header and at least 64 bytes. A datagram that does not fit is
  dropped whole; the sender is not told. The same happens when the page has no memory for it.
- Readiness: readable while a record (even empty) or a pending error is queued, writable while
  the socket's committed external datagrams leave room (below), and the error bit for a pending
  error without clearing `SO_ERROR`.
- `listen` and `accept4` return `EOPNOTSUPP`; `shutdown` of an unconnected socket returns `ENOTCONN`.
- WASI `fd_read`, `fd_write`, `sock_recv` and `sock_send` on a datagram socket move one record per
  call. `sock_recv` accepts `RECV_PEEK` and `RECV_WAITALL` and reports `RECV_DATA_TRUNCATED` (`1`)
  in its `roflags` when the record did not fit.

Addresses use an ABI-neutral wire format: `INET4` is 7 bytes (`[1, port_be: u16, ipv4: 4B]`),
`INET6` is 23 bytes (`[2, port_be: u16, ipv6: 16B, scope_id_le: u32]`), and `UNIX` is `1 + N`
bytes (`0 <= N <= 108`, `[3, sun_path: N bytes]`, where `N = 0` is unnamed, a leading NUL byte
selects the abstract namespace, and other non-empty names resolve as POSIX pathnames under the
calling process's kernel root and `cwd`). Output address calls allow `addr_ptr == 0 && addr_len_ptr == 0`,
truncate to `*addr_len_ptr`, and write the full wire byte length to `*addr_len_ptr`.

Options (`getsockopt`/`setsockopt`) support `SOL_SOCKET` (`1`: read-only `SO_TYPE` `3`, `SO_ERROR`
`4` which clears on read, `SO_ACCEPTCONN` `30`, `SO_PROTOCOL` `38`, `SO_DOMAIN` `39`; read-write
`SO_REUSEADDR` `2`, `SO_SNDBUF` `7`, `SO_RCVBUF` `8`, `SO_KEEPALIVE` `9`, `SO_LINGER` `13`,
`SO_RCVTIMEO` `20`, `SO_SNDTIMEO` `21`; on datagram sockets `SO_BROADCAST` `6`, which reads `0` and
refuses `1` with `EOPNOTSUPP`), `SOL_TCP` (`6`: `TCP_NODELAY` `1`, TCP only), and `SOL_IPV6` (`41`:
`IPV6_V6ONLY` `26`). Blocking `recv`/`send`/`connect`/`accept4` park directly on the lane's
non-recycled `NET_WORD_PARK` word with cancel-before-effect signal handling.

An empty socket write reaches the send operation through `Wasi.fd_write`, `Wasi.sock_send`,
`runtime_proc.write` and `runtime_net.send`. It returns 0 on a healthy stream. A TCP socket that
has never connected reports `EPIPE`, as does a stream after `SHUT_WR`. After a TCP reset, the
first write reports any pending `ECONNRESET` without a signal. Once that error is consumed,
even an empty write fails with `EPIPE`. An empty pipe write returns 0 even when the last reader
has closed.

When the page has no memory for a loopback stream's bytes, a write returns the bytes accepted so
far, or fails with `ENOBUFS` if none were. A blocking write returns too instead of waiting. The
connection stays usable, and a failed `sendmsg` queues no rights, so the call can be repeated.

On `EPIPE`, kernel socket writes and non-empty pipe writes raise `SIGPIPE` on the main thread,
subject to the signal mask and disposition. A pipe write whose last reader left after part of its
bytes went in returns their count and raises `SIGPIPE` too, as Linux's `pipe_write` does. `MSG_NOSIGNAL` suppresses the signal. Other threads
and host diagnostic writes discard it. [Preview 1 launch sockets](#preview-1-launch-sockets)
return the error without raising a signal.

Preview 1 uses `fd_write` for both `write` and `writev`. When all vectors are empty, Waffle
libc checks the descriptor with `fd_fdstat_get` and returns zero for a writable descriptor
without calling `fd_write`. This preserves the different Linux results for the two calls.

### Outbound egress

Each process holds one page-owned `NetworkEgress` record (`{ connect?, datagram?, resolve? }`).
A worker launch that passes `WorkerLaunchOptions.networkEgress` sets it for that process from that
launch on, once the page accepts the launch; a refused launch changes nothing. Waffle copies the
record once and never sends it to a Worker. A launch without one keeps the process's record across
`exec`. A spawned or `fork()`ed child takes the record of the image that issued it, whether or not
that image has a socket lane. The page captures it when it receives the spawn, so a parent that
later execs with another record or is reaped before the child launches does not change it. A spawn
from an image the page did not launch, such as a host command, gives the child no record. The page
drops an image's record once the owner settles that image after `exec` or exit. A
`fork()` child in child mode connects with its parent's record. The record does not decide whether
a process gets a lane.

A non-loopback TCP `connect` calls the caller's `connect` and keeps that connection for its
lifetime: a connected descriptor inherited by another process, or kept after its parent exits,
still reaches the same peer. An unconnected socket carries no authority; its `connect` uses the
calling process's record and returns `ENETUNREACH` when that record has no `connect`. DNS
queries use `resolve`; see [Name resolution](#name-resolution).

The target a guest `connect` hands to `connect` is numeric: `{ host, port, names? }`. `names`
holds up to two names, the most recent first, whose answers through the kernel DNS forwarder gave
the calling process's record that address. Each record keeps these hints for at most 4,096
addresses, dropping the least recently used, and at most two names per address. A name lasts
until the shortest TTL along its answer's CNAME path runs out; a later answer for it sets a new
expiry from its own TTL (a TTL of zero removes the hint at once), and a connect never renews it.
The names are read when the connector is called, so none has expired by then. A v4-mapped IPv6 address finds the hints
of the IPv4 address it maps. Hints are candidates only: `host` is still the one target, and a
connector such as the relay client resolves each name again before it lets the name authorize
`host`. Without a live hint the target has no `names`.

A UDP send to a non-loopback peer uses the caller's `datagram`. The socket's first external send
opens one association with `datagram.open(4 | 6, signal)` (the socket's family) and binds the
socket to an ephemeral port if it has none; `connect` to an external peer only checks that the
caller has `datagram` and opens nothing. The association stays bound to the record that opened
it: a send on it by a process holding any other record, or none, returns `EACCES`, including
through an inherited descriptor. A process with the same record, such as a spawned child that
inherited it, sends on it normally. Receiving needs no authority. Each datagram's target is
`{ host, port, names? }`: the numeric peer and the names the calling process's record holds for it,
chosen as for TCP above but read when the send commits. A committed datagram may wait in the queue,
so a name can expire before the connector sees it. That is harmless: the relay looks each name up
again and admits `host` only if the name still answers it.

A send commits when the socket queues it for the association, before the association has
opened; the call then returns the datagram's length and never reports it retryable. The queue
holds at most 64 datagrams and `SO_SNDBUF` bytes (an empty queue takes any one datagram); while
it is full, a nonblocking send returns `EAGAIN`, a blocking send waits (honoring `SO_SNDTIMEO`,
cancellation and signals, which leave nothing committed), and the socket is not writable. A send
goes where it was addressed when the call started: a `connect` while it waits changes only later
calls. Raising `SO_SNDBUF` so that more fits wakes waiting senders and `POLLOUT` waiters; a change that adds no room wakes nobody. Queued
datagrams go to `trySend` in order while it returns `true`, then wait for `writable()`. None
exceeds its destination's limit: 65,507 bytes to an IPv4 or IPv4-mapped peer, 65,527 to IPv6. Received
datagrams are handed over synchronously and queued whole or dropped whole under the receive
limits above; a connected socket drops those from any other peer.

If `open` throws or rejects, or `closed` settles, the association is gone: its queued datagrams are
dropped, and the socket gets a pending error that the next call returns and `SO_ERROR` reports
(`NetConnectError` codes map as for TCP, anything else and a close the socket did not ask for
are `ECONNRESET`). The next external send opens a new association with the caller's record. The
socket owns the association: the last close of its descriptors and runtime disposal
abort an open in flight, close the association, and close one that opens late.
Waffle reports no ICMP errors for external peers.

### Name resolution

Programs linked with `waffle-sockets.o` carry musl 1.2.6's resolver (`getaddrinfo`,
`getnameinfo`, `gethostbyname`, `res_query`, `res_send` and the rest of `<netdb.h>` and
`<resolv.h>`). As on Linux with musl, it reads `/etc/hosts`, then asks the nameservers in
`/etc/resolv.conf` over UDP, retrying over TCP when a reply is truncated; it does not read
`/etc/nsswitch.conf`, and it maps service names with `/etc/services`. Waffle synthesizes all three
files (see [Synthetic `/etc` files](#synthetic-etc-files)): `/etc/resolv.conf` names the forwarder
below with musl's default `timeout:5` and `attempts:2` written out, and `/etc/hosts` names
`localhost` for both loopback families. A physical file at one of those paths replaces the
synthetic one.

UDP and TCP port 53 belong to the kernel, so `bind` to port 53 on any loopback address, wildcard or
family returns `EACCES`, as on Linux for a user who isn't root. A kernel DNS forwarder serves
`127.0.0.1:53` (not `::1`), like Docker's embedded DNS or systemd-resolved's stub listener. It is
not a listener: it never appears in listener snapshots or previews. It starts serving when the
runtime serves its first socket lane or a page-side [name lookup](network-lookup.md) first needs
DNS; before that, a datagram to it is dropped and a connection to it closed. Page-side lookups
(`RuntimeNetwork.lookup`, `NetHost.lookupStart`) send their queries through the same exchanges,
under the egress record their caller or helper holds.

- **Queries.** It serves queries with `QR` clear, opcode `QUERY`, one question and class `IN`.
  Another opcode, another class or an `OPT` question gets `NOTIMP`; an unreadable question, two
  `OPT` records or a UDP query over its reply limit gets `FORMERR`. A message shorter than a
  header, or one with `QR` set, gets no reply.
- **Authority.** A query goes to the `resolve` of the egress record its sender held at that
  `sendto` (UDP) or at its `connect` (TCP), never one chosen by source port or by whoever started
  the forwarder. With no `resolve`, as for a process without one or a ring helper's connection,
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
  late and failed exchanges add nothing.
- **Truncation.** An answer `resolve` returns with `TC` already set may hold partial record sets
  (RFC 2181 §9), so it neither adds nor removes a hint. The forwarder's own truncation of a UDP
  reply over the guest's limit does not affect learning: the hints come from the complete answer
  `resolve` returned. The guest's retry over TCP is a new exchange through `resolve`, so its
  answer, which the UDP size limit does not cap, may differ and teaches hints of its own.
- **Bounds.** At most 64 exchanges per runtime wait on `resolve`; another query gets `SERVFAIL`
  at once. At most 16 TCP connections are open; another is closed at once. A connection reads no
  further while 4 of its queries are unanswered or unsent, so at most four replies (up to
  65,537 framed bytes each) wait for a client that does not read. It closes after 10 s in which
  it neither read a query nor wrote reply bytes, unless an exchange is still pending. The
  reserved UDP port holds one of the 512 endpoint records.

## Fork (Phase 1)

```text
runtime_proc.fork_begin() -> i32
runtime_proc.fork_exit(code: i32) -> i32
runtime_proc.fork_restore() -> i32
```

Phase 1 fork supports single-threaded, statically linked images with private linear memory and a process owner:

- `fork_begin()` checks the profile (returning `-ENOSYS` on the thread route, when sibling threads live, for shared memory, memory groups, link plans, graphics, or custom executor namespaces, and `-EAGAIN` when already in child mode). On success it reserves a hidden child PID and child VFS context in one owner request, snapshots linear memory (charged to the physical image until restored or Worker stop), switches to a local child signal view and child descriptor layer, and returns `0`. Any pre-entry failure rolls back the snapshot, charge, and reservation and returns `-ENOMEM` (or the negative WASI errno).
- While in child mode:
  - `getpid`, `process_id` and `thread_id` return the reserved child PID. `parent_process_id` returns the parent's logical PID. After `fork_restore()`, the caller sees its original task ID again.
  - `thread_id_of` returns `-ENOSYS`: the borrowed child has no threads of its own and never resolves the parent's.
  - `exec` runs precommit target validation on the page (checking static `_start` and `memory` exports and refusing hosted targets with `ENOEXEC` after admission policy) before committing a staged child successor through the owner. Negative errnos keep child mode active for retry or `_exit`.
  - `fork_exit(code)` commits a preset-outcome exit without launching a Worker.
  - Child-mode terminal triggers (`fork_exit`, successful `exec`, or a child-local terminating signal via `signal` (including mode `9`, `ABORT`), `signal_mask`, or `default_signal`) return `+1` to signal a pending parent landing. Until `fork_restore()` runs, every other host import traps, except `runtime_proc.signal(0, 4)` (`CHECK_FATAL`, which returns `+1` so libc `EPIPE` write/send wrappers can jump to `fork_restore`) and up to 16 internal `runtime_proc.__waffle_fatal` checkpoints inserted by `rewriteInterrupts` on landing function prologues (each still polls the physical outcome so a physical kill unwinds immediately; the 17th checkpoint traps).
  - Refusals in child mode: `spawn`, `inherited_fd`, `access_*`, `setpgid`, `setsid`, `poll` kinds 3/5/7, `path_open_cooperative`, and `runtime_fs.watch_*` return `-ENOSYS` (`ENOSYS` for WASI/fs calls); `waitid`, `wait_job`, `start_status`, `release_start_status`, `probe_process`, `job_of`, `spawn_error(pid != 0)`, and `poll` kinds 2/4/6 return `-ECHILD`; non-self `kill`, `kill_job`, `kill_group`, `getpgid`, and `getsid` return `-EPERM`; POSIX `runtime_fs.fd_lock` returns `ENOLCK` (OFD locks remain allowed); `wasi_snapshot_preview1.proc_exit` traps.
- `fork_restore()` restores the snapshotted linear memory (zeroing any grown extent and refreshing host views), drops the snapshot charge, exits the child descriptor layer and signal view, and returns the child PID (`> 0`). Calling `fork_restore()` with no pending landing traps.
