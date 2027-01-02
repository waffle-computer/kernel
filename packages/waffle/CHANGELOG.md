# @waffle-os/runtime

## 0.0.216

### Patch Changes

- 9cbaa3f: Pass `networkEgress` to `runtime.boot()` to let PID 1 and its descendants open TCP connections and look up names. Every program in the system shares the connector, so check each destination in `connect`.
- e88bb28: Firefox can wait for a sleeping disk Worker when you clear a site's data while a workspace opens. The page now wakes the Worker again if Firefox is still waiting after the first wake.
- ae36816: `tcflush` leaves the cursor of a terminal in its column, as on Linux. Before, a tab that was typed after it and taken back could wipe letters in front of it.
- ae36816: Two datagram sockets that both set `SO_REUSEADDR` can have the same port, as on Linux.
- b26bb19: Open a folder with `runtime.filesystem.root(path, { asUser: true })` to work with the same permissions as programs. Programs can keep editing their files after a page replaces them.
- ae36816: A program with a JavaScript adapter can send up to 1 MiB to the kernel in one write. Concurrent appends of that size stay whole when the page cache has room and no program has mapped the file.
- f9057cb: After a power cut, a volume near its last file number could give a new file the number of a saved one and overwrite it. When no numbers remain, creating a file now returns `ENOSPC`, also after a restart, and you can still read, change and remove saved files. `/tmp` then keeps its old files until you remove them. It takes about two thousand million new files to get there, or about 2,000 starts that each skip numbers after lost commits.
- b66f772: A saved workspace that had used up the numbers of its log said that later changes were saved, and lost them at the next start. Now `sync()` and `fsync` fail with `ENOSPC` when there is something to save. The system still starts, and everything saved before is there. It takes about two thousand million saves, or about 2,000 starts after which saved changes were missing.
- ae36816: A program with a JavaScript adapter can start another one with argument lists of up to 2 MiB, like any other program. Before, about 128 KiB were too much.
- 12f4d78: After a power cut that lost commits in the middle of the disk's log, a new file could get the number of a missing one. That took an earlier start that had already skipped numbers, and a file of which only its removal or a folder inside it was left. Both count now. Only Safari and Firefox on Apple's systems can lose commits that way. Saved files were never affected.
- b26bb19: `CLOCK_MONOTONIC` no longer seems to go back when one thread or process hands a reading to another one. A reading could be up to some microseconds smaller than one that another Worker had made before it.
- c95ee61: A Worker that has just been given a process gets no second one while another Worker rests. When a program there ended or went to sleep at that moment, both processes shared one processor until one of them ended.
- 64a1826: A program that imports `wasi.thread-spawn` twice is refused with `ENOEXEC`, as the documentation says and as `wafflify` does. Before, the kernel ran it.
- 2c3334f: `runtime.registerProgram` and `ProgramDefinition` are gone. After registering an adapter, use `const installation = await installPrograms(runtime, [{ name, programs: [{ path, adapter, source, preload: true }] }])` and call `await installation.dispose()` to remove it. A conflict rejects the installation with `ProgramConflictError` and the occupied path.
- c14ed61: A program that reads a large file from its start to its end in small pieces waits for the disk much less often. Once a few of its pages are in memory, each question to the disk Worker brings more of them, up to 256 KiB at once. A read somewhere else in a file brings what it asks for and hardly more.
- 4ac6dd9: Opening many small files for the first time takes less CPU time. The disk worker skips unused rows when it checks for files mapped into memory.
- 1ba6f8e: A read can use another installed package with the same bytes if the first source fails or the package is removed. If the compiler runs out of executable memory, the next start tries again. A failed preload also leaves the first start free to retry. An explicit preload retries a refused program and compiles programs already in the system image.
- 0dd50d4: Programs that can map shared files now reuse a WebAssembly instance across threads in the same Worker. This reduces memory use and thread startup work even when the program never maps a file.
- eef4d86: Threads of the same process can now share one WebAssembly instance in a Worker. This saves memory and startup time for programs with large function tables. Each thread keeps its own stack and thread-local variables.
- 1f1e049: Many quick starts of programs with an adapter work in Chromium. Before, such a start was refused with `ENOMEM` (126 in a shell) when about 120 others had ended within two seconds, if their Workers stood still at the end as those of Bun do. Chromium keeps the memory of such a Worker for that long. Now the start of a program with an adapter asks the browser for memory again, as other starts do. While Workers that have been ended still have their memory, every start, `fork` and `exec` goes on asking for up to three seconds. A program with an adapter that a shell starts, or that another program goes on as with `exec`, always does so when it gets no memory. It used to end with 126 at once.
- 87f9e88: Browsers compile packed programs as they download when the program has a receipt and needs neither fork nor an adapter. A source function can return a Response to report progress. Reading the installed file can request its bytes again, so supply the same package on later visits.
- ae36816: A blocking write to a terminal goes on as soon as all of it has room. Before, a short write could wait for twice the room it needed.
- c95ee61: A program that is built for `wasm32-wasip1-threads` and starts no thread runs. Linkers leave `wasi_thread_start` in it and drop the import `wasi.thread-spawn`, and the kernel refused that with `ENOEXEC`. Every such program from Rust's ordinary target was refused, the first hello world too.
- 6025e3f: On Linux directories mounted in Node or Bun, `touch` now uses the filesystem clock for existing files as well as new ones. This keeps timestamp rounding from making `make` run a rule twice or skip a rebuild.

## 0.0.215

### Patch Changes

- 26ca124: A program whose upload another computer refuses gets the answer. The runtime used to end the whole connection as soon as a write to the other computer failed, so the page that a web server sends with a 413 was lost. Now the program can read the answer. If the connection breaks behind it, one `ECONNRESET` is pending, which a write, a read behind the last byte or `SO_ERROR` takes. If the answer ends well, the program reads the end. A write right after that can still succeed and is dropped. Once Waffle has closed its side of the socket, writes fail with `EPIPE`. When for ten seconds after the refusal no bytes come and the program makes no room for the next piece, the connection is reset. The program keeps what is in its socket then, and the rest of the answer is lost. A piece of up to 4,096 bytes needs room for all of it.
- e53afdc: Some C, C++ and Rust programs that call `mmap`, even only for private memory, have to be built again. This is about programs that were built with Waffle's C library 0.4.20 to 0.4.37 and weren't prepared. They don't start any more: a shell says `Exec format error`, and a page gets `start-failed` with `ENOEXEC`. A message on the console names `mmap_shared_attach` or `mmap_shared_detach` of `runtime_fs`, two calls that the kernel no longer has. Build them with the new C library, or prepare them in their build. A prepared one that maps a file as shared and writable still gets `Function not implemented` from `mmap` until it is built with the new library. None of the programs in `programs-v0.0.44` is affected.
- 6b79d47: When a slow browser doesn't say in time whether the workspace's file is still there, and the file finishes closing meanwhile, the runtime ends without an error. Until now it reported a possible loss, although everything was saved.
- 9941d06: Waffle dates file changes a few milliseconds behind the computer's clock. This keeps browser clock rounding from making `make` warn that a new file is in the future or `find -mtime 0` miss a file just after `touch`.
- e53afdc: Programs can send open files to each other over Unix stream sockets with `sendmsg` and `recvmsg`. `SO_PEERCRED` tells the user and the group that the other process had, and no longer always the default ones, and a client is told who called `listen`.
- 9910fc0: Programs that run at the same time start faster when that happens again. A Worker kept at most 12 instances and 30 MiB of ended programs, which is room for three `bash`. Eight `bash` scripts at once made it throw most of them away and build them again. For ten to twenty seconds it may now keep more, but with the programs that run no more than what ran in it at the same time. Other programs that start take that room.
- 3801b9f: The pinned Waffle libc is 0.4.38. Threaded C programs can now start a child with `__waffle_fork_call` without a continuation transform. Threads sleep when they have to wait for the allocator, and long `poll` and `select` lists use the heap. `iconv` supports Windows CP932 file names and reports `EILSEQ` when the target encoding lacks a character. After `ungetc` at the start of a file, `fflush` discards the pushed byte even though it returns an error.
- e53afdc: Programs with shared memory can map files with `mmap(MAP_SHARED)`. Other processes see what they store there, `read` and `write` see the same bytes, and `msync` brings them to the disk. A file can get longer or shorter while it is mapped. A program prepared with `storeNotes` notes where it writes, so the kernel doesn't have to compare the whole mapping. Atomic instructions, mutexes and semaphores between processes need `storeNotes` too: without it an atomic instruction changes only the process's own copy.

  Changes in mapped files are saved together with the other changes, also when the page is closed. When the storage is nearly full, as much is saved as fits, and `msync` and `fsync` report `ENOSPC`.

  The page and its local services can read changed rectangles from a mapped file with `readRects`. A local service can also exchange open files and pipes with programs.

- e53afdc: Unmounting a `tmpfs` fails with `EBUSY` while a program has one of its files mapped, also after the program has closed the file.
- e53afdc: Add anonymous memory files and file seals to the Rust kernel. Programs can reserve space in sparse files with `posix_fallocate`. If the call runs out of space, the file keeps its previous length.
- e53afdc: A program with an adapter can leave out the pointers for what `recv`, `recvfrom` and `recvmsg` have received, as the host ABI allows. Before, that filled the rest of its buffer, or of its list of descriptors, with bytes of earlier calls. With `MSG_WAITALL` and more than 64 KiB, such a call could also write over descriptors that had come, or stop too early.

  It can also leave out the pointer for the length of `send`, `sendto` and `sendmsg`. Before, such a call with more than 64 KiB could stop after the first 64 KiB, answer success and write the length to address 0 of the program.

  A signal handler of such a program can make calls of its own while another call waits. Before, what the last of them had written was written a second time when the waiting call ended, with other bytes.

- 89b7dd1: Fix a spurious `ENOMEM` when two programs look up names in the same directory before the disk brings it back into memory.
- e53afdc: `loadWafflifyPreparation({ storeNotes: address })` prepares a program so that it notes where it writes in shared memory. A host can then find what the program changed in a shared mapping. Programs prepared without the option come out exactly as before.
- 71f2893: Fixed a bug that could freeze a Firefox page indefinitely if a Worker stopped in the middle of a change while several calls from the page were waiting.
  Those calls now use less processor time while they wait in any browser.
- 4e12e5a: When the browser refuses a site's files and gives no reason, as Firefox can while the site's data is being cleared, the error of a start that fails now says so. Before, the error was about a mistake in Waffle's own code and didn't name the cause.
- 6f29beb: The Rust SDK's folder is no longer named after the place of the Rust toolchain or the version of Linux, so these two no longer change a program's bytes. The folder has its own copy of the compiler and takes about 390 MB more.
- 911b111: Rust programs with threads can spawn a command with a `pre_exec` closure. The closure runs in the child before the other program starts.
- 7347a89: A program with the full 4 GiB of memory that runs a child of `fork` in its own place no longer finds bytes of that child when it makes its memory larger.

## 0.0.214

### Patch Changes

- 08e70de: What a program types into a terminal arrives also when nobody reads the echo of it. Before, input stopped for good once the terminal had no room for more echo.
- 4db419f: `stageProgram` takes `oneCallerInlineMaxNodes`, a lower limit for the functions that `wasm-opt` inlines into their only caller. When Wafflify refuses a function that is too large, the error now has its name, its size, the limit and this option.
- 85b93bf: A preview shows an answer whose header or reason has a letter outside ASCII, such as `filename="café.pdf"`. Before, the page got an error instead of the answer. Header values now have one letter for each byte, both ways, as in `fetch` and in Node. That includes `Cookie` and `Set-Cookie`. 0.0.213 took a cookie as plain text, such as `日本`, and wrote it as UTF-8. Now that is refused: a host that keeps its own cookies has to turn text into UTF-8 bytes, one letter for each, and back.
- b870bea: Firefox no longer loses or repeats bytes between a page and its programs. When Firefox collected garbage in the middle of a call into the kernel, it could make that call twice. Up to 8 KB of what a program wrote could be missing in the page, up to 8 KB of what the page sent could reach the program twice, and a page's write to a file could fail with `EIO` after it had worked. This came with 0.0.213. Chrome, Edge and Safari never did it.
- 269b6c0: Programs can start a child in a function with the new kernel call `runtime_proc.fork_call`. The child gets a copy of the memory and begins in `wasi_thread_start`, so the program needs no preparation for `fork`. It works beside threads that go on, in programs that Wafflify has never seen, and in a `vfork` child. To prepare a program with this import, use the `wafflify` of this release or a later one.
- 4a189d5: A program with threads that begins with more than 256 MiB can start more commands when the page has no room for its maximum twice. For the memory of a forked child, or of a parent that goes on after a fork, the runtime then asks for the next power of two above the program's present size before it asks for exactly that size. A program that grows between two forks can use one memory for its children again, instead of a new one for each.
- 1724ec6: A program that imports one of these old calls of `runtime_proc` doesn't start any more: `exec_access`, `inherited_fd`, `interrupted`, `job_of`, `kill_job`, `pipe`, `poll` and `wait_job`. The start fails with `ENOEXEC`, and a message names the call. In 0.0.213 such a program still ran. Build it again with the current C library. In your own code, use `posix_spawnp` and `waitpid` to run a child, or `execvp` to replace the current program.
- 9e736f8: A page that starts in the middle of a clear of the site's data looks at the site's folder once more before it lists it, and before it looks up or makes a file in it. Before, it could do so in the old folder, and Chromium then refused the site's files to every page until the browser was started again. Chromium 159 can still do so in rare cases.
- e177b3a: What to change in an app that used 0.0.212:

  - **Programs.** [Prepare again](https://github.com/waffle-computer/kernel/blob/main/docs/contributor/program-builds.md#build-programs-for-one-version-of-the-runtime) each program that you ship prepared. 0.0.212 had host interface 10, and this version has 11. A program that imports an old process call, such as `job_of` or `poll`, fails with `ENOEXEC`. Waffle libc 0.4.34 and older can bring these two in, so build with the current one.
  - **Saved workspaces.** This version can't read what 0.0.169 to 0.0.212 saved with `storage: "opfs"`. When only such a workspace has the name, a start and `workspaces.eraseCorrupt(name)` fail with `UNSUPPORTED_FORMAT` and leave it as it is. When a workspace that this version saved has the same name, that one goes first: a start opens it, and `eraseCorrupt(name)` looks only at it and **deletes it if it is corrupt**. Neither says anything about the old one. [Copy the files out with the old version](https://github.com/waffle-computer/kernel/blob/main/docs/reference/compatibility.md#move-an-existing-workspace). Workspaces in IndexedDB, and those that a version before 0.0.169 saved in OPFS, aren't found at all.
  - **Missing files in 0.0.212.** If it opens a workspace but shows none or only some of its files, look with 0.0.204 too. This happens on a site where 0.0.204 or an older version ran after a newer one. From 0.0.205 on, a new site has its workspaces in another folder, and 0.0.212 looks only there. Both folders can have a workspace of the same name, each with other files.
  - **Options that are gone.** `onProcessAdmission`, `observeOperations`, `hostIdentity`, `processHost`, and `fs`, `opfsIo`, `preview1`, `notification` and `processOwner` of `workers`. `createRuntime()` throws a `TypeError` if one of them is set.
  - **Your own disk Worker.** An app that gave `workers.fs` and `workers.opfsIo` removes both, and the runtime starts its own. If the page has to make it itself, pass it as [`workers.disk`](https://github.com/waffle-computer/kernel/blob/main/docs/guides/bundlers.md#without-vite).
  - **Options that aren't built yet.** `memoryGroups`, `launcher` of `programs`, and `media` and `audioWorklet` of `workers`. `createRuntime()` throws `NotBuiltYet` if one of them is set.
  - **Node and Bun.** Leave out `workers`. `nodeWorkers()` is gone, and the runtime starts its own threads.
  - **Adapters.** `registerAdapter()` takes [the address of a module](https://github.com/waffle-computer/kernel/blob/main/docs/guides/program-adapters.md) instead of a function, and works only on a page.
  - **`argv0`.** Leave it out of a package's program. Each program gets the `argv` that it is started with.
  - **Saving.** In place of `filesystem.flush()`, call `sync()`. Nothing replaces `filesystem.drain()`, which also waited for reads under way. First await the operations that have to finish, then call `sync()`.
  - **Several tabs.** `connectRuntimeView()` and `createViewPort()` are gone. Another tab can show terminals through `joinWorkspace()` and [`lease.serve()`](https://github.com/waffle-computer/kernel/blob/main/docs/guides/runtime-views.md), which 0.0.212 has too. Its `output` now carries frames instead of bytes. Nothing replaces a view of a folder or a picture.
  - **Workspaces.** The object `workspaces` has only `eraseCorrupt()` left. A runtime opens its workspace with `filesystem: { storage: "opfs", name }`.
  - **Rooted folders.** `stageTree()`, `publishTree()`, `unpublishTree()` and `statMany()` are gone.
  - **Network.** `network().createHelper()` is gone. The option `networkEgress` of a command gives its programs a way out.
  - **Also gone:** `processes()`, `registerHostAdapter()`, `retainConsumer()`, `operationDiagnostics()`, `identities` and `hostIdentity` of the runtime, `display().grant()`, packages with a `command` that runs on the page, and modules registered with `cooperative: true`.
  - **Package entries that are gone:** `./adapter/*`, `./workers/fs`, `./workers/preview1`, `./workers/notification`, `./workers/process-owner` and `./testing/storage-runner`.

  [`linkedSource()`](https://github.com/waffle-computer/kernel/blob/main/docs/guides/link-libraries.md) replaces `prepareLinkPlan()`:

  - Instead of `prepareLinkPlan(plan)` with `module: plan.entryModule` and `linkPlan: plan.shared` in the Worker's request, pass `source: linkedSource(plan)`.
  - An adapter, `linkedWorkerHooks()` and `instantiateLinkPlan` in your own Worker aren't needed any more. The program runs in the kernel's Workers.
  - Leave out `cooperative: true` and `checkpoint` of each part. `initializeMemory`, `initialize`, `reserve` and `id` stay the same.
  - The hook `instantiated` read the core's data before the constructors. Do that in a function of the core, and name it last in the core's `initializeMemory`.
  - Instead of `plan.memberModule(id)` for checks of your own, compile the part yourself in its `source` function, before you return its bytes.

- 08e70de: `tcflush` on the master of a terminal discards what the program has printed and keeps the input that has arrived, as on Linux. Before, `TCIFLUSH` there threw the input away.
- 13eb93e: A page needs less memory for installed programs that can fork, for example 5.8 MB less with bash and git. It keeps no second copy of their bytes any more. When a program's copies for `fork` can't be loaded, the page reads the program from its installed file. If that file was changed or deleted, the page calls the package's `source` once more, which has to bring the same bytes. If the package is uninstalled by then, that `fork` fails with `EIO`, and the program goes on.
- 89fc2e5: `@waffle-os/runtime/tooling` has a Go SDK: `installGo` and `goBuildEnvironment` build Go programs with the official toolchain and four changed files of its standard library. Such a program sees the real mode of a file and keeps it, `os.Chmod` changes it, and `umask` counts. It takes its current folder from the kernel instead of `PWD`, and `link/../file` is the same file as on Linux.
- 979d018: A Go program from the SDK in `@waffle-os/runtime/tooling` starts as on Linux. When its standard input, output or error is closed, as after `2>&-`, it opens `/dev/null` in its place, so no warning ends up in the file that it writes. It knows time zones: `TZ`, `/etc/localtime`, `ZONEINFO` and every zone that Waffle has. The new `GO_MAXIMUM_PAGES` is the memory that a Go program may have at most, 3.75 GiB, for `privateMaximumPages` of `stageProgram`.
- 56af6cf: In programs built with the Go SDK, relative paths start at the current folder itself instead of at its name, except when a file is opened. `os.Stat`, `os.Chmod`, `os.Mkdir`, `os.Rename` and the like now work when a folder above may not be searched, and can't reach another folder that takes the name of the current one.
- b8eaa0c: Programs with a large heap no longer slow down in Safari. WebKit copies all of a memory at each step once a page has several programs. A program with an adapter grew by one small step at a time, and so did every program near its maximum or near the limit of the page. Now all programs without threads grow in a few large steps. A step that takes more than the program asked for leaves at least as much for the other programs of the page. The memory that an adapter sees in `guest.bytes` and `guest.view` can therefore be longer than what the program has; `guest.holds` tells how far that goes.
- e95c7c2: When the page reads, lists or writes files that are only on the disk, or finds the lock of the files taken, it goes on as soon as the disk has answered or the lock is free. Until now it waited for the next run of a timer, and a browser runs the timers of a hidden tab only once a second or less. So the first look at a large folder is much faster, and doesn't take seconds in a hidden tab.

  `writeFile` that finds no room in memory leaves a program of the system and a file whose contents are still to come as they were. A watch tells names that are no UTF-8 as `listFiles` does.

  When two threads call `exec` at once, the arguments of the slower one are freed at once. While new names find no room, a file can still get another one that needs no more room than its old one, unless a folder that came back from the disk has taken the last of it.

- 465ae3a: Chromium now keeps a page for going back in most cases in which one of its Workers was only just starting when the page was left. Before, that Worker asked for a lock of its own page, which made the browser drop the page with all its programs.
- a1ba403: A program with an adapter can start an ordinary one again while the browser has no memory for a moment: that one waits and then runs. It ended with 126 when the Worker that was to start it got no memory at once. If none comes within three seconds, it ends by `SIGKILL`, because nothing is kept back for it.
- 2726d94: C programs built with Waffle libc behave more like the same programs on Linux. They read and write files through buffers of 4,096 bytes, keep the unread input of a pipe in `fflush`, take options in glibc's order, and start scripts without a `#!` line from `execvp`. `strftime` knows glibc's formats, and a rule in `TZ` can change the clock at any hour from -167 to 167. Programs can call `lockf` and the functions of `<err.h>`. `sysconf(_SC_ARG_MAX)` is the kernel's 2 MiB, and `<limits.h>` no longer defines `ARG_MAX`.
- 85b93bf: A preview shows the answer of a server that ends the lines of its head without a carriage return, as `printf 'HTTP/1.1 200 OK\n\nhi'` does. Before, the page heard that the server gave no answer.
- 859bd79: A process can have 128 threads beside its first one, where it could have 32. A page has room for 312 processes and threads, where it had room for 120. Each page reserves 0.9 MB more shared memory for that at its start.

  When more than about 120 programs or threads begin to wait at the same moment, they no longer fill the stack of their Worker. Firefox could end one of them for that.

- 85b93bf: A program can connect through the relay to an address that it looked up a moment ago, also when the DNS lifetime of the answer was 0 or is over. Before, it got "Permission denied". The page's connector now gets a name in `target.names` for at least 120 seconds after its answer, unless newer names or addresses push it out. If your own connector allows a destination by its name, resolve that name again first, as the relay does.
- b3a1168: `argv0` is gone from the type of a package's program. The new kernel never had it, and 0.0.213 refused such a package with `NotBuiltYet`. Leave it out: every program gets the `argv` that it is started with.
- c2648aa: A page in Safari no longer stands still for good, in rare cases, at the end of a runtime that ran programs with adapters. WebKit can block itself when a `MessagePort` that was sent to a Worker is freed while that Worker ends. In WebKit, programs with adapters now start without such a port. In every browser, the one that an adapter's `connect` gives a program is kept until its Worker is gone.
- a5f165c: If a program removes a file while you leave a page, the next tab can now warn you about unsaved changes. Previously the page could miss both the changes to the file and its removal.
- c172a46: Making a file or emptying one takes 3 to 5% less time in Safari and Bun. The checks that keep two files from sharing one place in the file tables had made it slower there.
- ebdc85e: A page that starts in the middle of a clear of the site's data notices when its file goes, also when the browser keeps the site's folder as it was. Before, it could go on for good and say that everything was saved.
- 87e5a26: A connection that `accept` takes from a Unix socket no longer has the options of its listener: `SO_RCVTIMEO`, `SO_SNDTIMEO`, `SO_LINGER`, `SO_KEEPALIVE`, `SO_REUSEADDR` and `SO_BROADCAST`. As on Linux, only a TCP connection does.
- 08e70de: A signal that waits both for a process and for the thread that calls `exec` comes twice to the new program, as on Linux. Before, one of the two was lost.
- 08e70de: A signal handler that runs before a system call returns finds the results of that call in memory, also in programs that run without the kernel's tables. They stay there when the handler jumps out. In a message or a listing of more than 64 KiB, the handler finds the count of everything moved so far and can no longer change what is sent next.
- 49b7617: `posix_spawn` and `exec` no longer report success for a program that then gets no memory. This happened when another Worker started it, mostly in the background: the child ended by signal 9 after three seconds and had never run. Now the program comes back and begins in memory that its first Worker has kept. If nothing is kept there either, the call fails with `ENOMEM`. Four kinds can still end by `SIGKILL` when the browser refuses their memory after `exec`: a program with shared memory, one that a program with an adapter starts, a program from a file outside the system image that a program with threads starts, and a forked child whose program isn't compiled yet, when nothing is kept for it.
- dfd97d3: The first `fork` of a program waits when the browser has no memory for the tool that makes the copies of its functions, or for the copies. All Workers give up the instances that they only keep, as they already do when a program starts. Before, `fork` ended with `ENOMEM` at once.
- 6024c6c: A program built with the WASI SDK, Rust's `wasm32-wasip1` or Go finds its files however it was started. Before, a parent that closed all descriptors for the child, or passed a file as descriptor 3, as Python's `subprocess` does with `pass_fds=(3,)`, left such a program without the root directory, and it could open nothing.
- ef69aec: Rust programs can start commands in their own process group or session with `Command::process_group` and `Command::setsid`, run `pre_exec` closures before `exec()`, and watch directories through `libc`'s inotify calls. `libc::fork`, `forkpty` and `daemon` now also work on `wasm32-unknown-waffle-threads`.
- c208cdb: Rust programs can lock a part of a file with `libc::lockf`.
- 6788e7d: Rust programs with threads now learn how many processors there are, from `std::thread::available_parallelism()` and from `num_cpus` 1.17.0. Both always said 1, so `rayon` and tokio's multi-threaded runtime had one worker unless the program chose a number.
- 5c34d58: With `--offline`, the Rust SDK takes its own crates from the source that Cargo's config names instead of crates.io. A program can now be built without a network from archived crates and an empty `CARGO_HOME`.
- 8b81d8b: The Rust SDK's link arguments no longer change the names of a program's crates, so a program that links two versions of a crate has the same bytes when the SDK is in another folder. With crates that the SDK patches, the SDK also has to be at the same place inside the program's workspace. `cargo waffle config` lists the arguments as `linkArgs` instead of `rustflags`.
- f76836d: A page takes `kernel.wasm` and `kernel-lanes.wasm` only from its own build of the package, and names a file of another one in a `RuntimeFileError`. After such a file, an HTTP error or something else in its place, the next try goes past the browser's cache. So once the server is right, the page can start again without a reload.

  If the Content Security Policy lets the page compile no WebAssembly, the start fails with the new reason `RuntimeFileFailure.FORBIDDEN`. Add `'wasm-unsafe-eval'` to the policy's `script-src`, and send that with the Worker scripts too.

  A program with an adapter fails when its Worker can't start, and no longer waits for its own bytes first. The next one tries again. The `signal` of a program's `source` is aborted when its load fails, too.

- 67f1f61: `setsockopt` takes `SO_RCVTIMEO` and `SO_SNDTIMEO` as Linux does. Microseconds below 0 or above 999,999 fail with `EDOM`. With seconds below 0, the calls that the option limits don't wait.
- a04e4fb: Published `tokio` 1.55.1 with its `net` feature and `socket2` 0.6.7 build and run through the Rust SDK. Programs can serve and connect over TCP, UDP and Unix sockets. `tokio` no longer needs the `tokio_unstable` flag, and `mio` moves to 1.2.6.
- 976a95c: Build Rust programs that use chrono 0.4.46 with its default features, nix 0.32.0 or walkdir 3.1.1 with the Rust SDK, on both targets.
- 08e70de: Unread terminal input is no longer overwritten when a program switches line mode off and on while a full buffer waits.
- 0e9cc27: - Whoever waits for room in a full pipe or local stream socket of 4 KiB is woken as soon as it can grow because memory became free elsewhere. Before, a `write`, `poll` or `epoll_wait` could sleep for ever when many pipes and programs had used up the kernel's blocks.
  - An edge-triggered epoll around another one no longer gets an event for a change that the inner watch didn't ask for, such as a timer that is watched with an empty mask.
  - An edge-triggered epoll around a level-triggered one gets an event each time that a full pipe or local stream socket has room again. Before, it missed those after the first when nobody looked in between.
  - An `EPOLLET` watch for room no longer gets an event when a pipe or local stream socket that had room all along gets more memory, or when a small message goes through it.
  - `waitid(P_PGID, 0)` and `waitpid(0)` wait for the group that the caller was in when it called, also when another thread moves the process to another group meanwhile.
- 395a7b7: `epoll_wait` without a time limit now hears of a timer that another thread or process adds to the epoll, or asks for again, while it waits. Before, it slept on when the timer came due, unless something else happened. `waitid` and `waitpid` now fail with `ECHILD` when the only child turns out to be one that `posix_spawn` could not start, instead of waiting for ever.

## 0.0.213

### Patch Changes

- 86f7b57: `access` with a mode or a flag that doesn't exist fails with `EINVAL`, as on Linux. Before, the kernel ignored what it didn't know.
- 8332299: A program with an adapter starts faster. The Worker that waits for the next one loads the adapter's module meanwhile. With `preload: true` that includes the first start. What a module does at its top level now happens before there is a program, and also in a Worker that may never get one.
- 9e89fee: A page finds the files of copies for `fork` that the program build has made, also for programs of packages, of `registerProgram()` and of `preparedReceipts`. The generated `<name>-prepared.ts` has their addresses in `prepared.copies`, and rows of `programs/manifest.json` name them in `copies`. The program has the SHA-256 of each file, and the page runs no other content. If nobody names a file, or if it is missing or wrong, the page makes the copies itself. `onError` hears of a bad file.

  A packed program says for which version of the runtime it was built. Another version refuses it with a message that says to build it again.

- 973f3e6: The kernel discards disk errors meant for a previous thread. It also waits for `fsync` and `sync` when the ticket counter wraps. Page syncs now wait across the signed 32-bit boundary.
- 7c43739: `sysinfo`, `statfs` and `fstatfs` also answer a program that runs in a Worker of its own.
- df32589: After the site's data was cleared, new pages can use the browser's file storage again. In some versions of Chromium, a page that was open during the clear could break it for the whole site until the browser was started again. Also, a sync is never reported as saved once the page has heard that the site's data may be gone.
- ceeea0e: A page that starts while the site's data is being cleared now costs a new tab its files less often. In some versions of Chromium (159 is one), listing the site's folder from before the clear could delete what a new tab had saved, without any error, or make the browser refuse the site's files to every tab until it was started again. The start and `eraseCorrupt()` now look once more whether the site was cleared, right before they list that folder and right before they ask for the volume's file. When they find a clear, they end with `OWNER_LOST`.

  It can still happen when the clear comes between such a look and the next file call, or right before `eraseCorrupt()` removes a damaged file. Chromium 161 no longer has this fault.

- 7cd5f15: A page that waits for a file which another tab still has open now looks before each new try whether the site's data was cleared. When it finds a clear, its start ends with `OWNER_LOST`. Before, it asked for the file once more, and some versions of Chromium could then refuse the site's files to every tab until the browser was started again. `eraseCorrupt()` looks before each new try too.
- ec5782e: A clear of the site's data no longer breaks the browser's file storage when the page is busy at that moment, and does so far less often when the page has only just started. The disk Worker now finds out by itself that everything was cleared, instead of waiting for the page to say so. A page that was still starting during the clear hears of it too, and a start that the clear ends fails with `OWNER_LOST` and not with `EIO`. In WebKit that no longer takes eight seconds.

  In Chromium before 161, two moments are left in which a clear can still break the site's file storage: between two file calls of a page that is starting, and in the first 20 seconds of a new site. A second clear or a restart of the browser repairs it.

- d9e45d5: A call already waiting for I/O keeps waiting when another process sets `O_NONBLOCK` and an unrelated event wakes the caller. Programs can also use `fchmod` and `futimens` on an open named pipe, even after its name has been removed.
- f4f6d59: `boot()` works on the new kernel. The program starts as process number 1, with the console as its input and output. Programs find the console as `/dev/console` too. When the system is over, each of its terminals still has all that was printed, also for a page that reads it only then.

  An executable that doesn't exist no longer makes `boot()` reject. The system is over at once instead, and `result` says that process number 1 failed to start.

- 52f955b: Pass a graphics session to `runtime.boot()` to let PID 1 and its descendants open graphics connections. A foreign or revoked session leaves the runtime free to boot again.
- 4de9936: After a save that failed, the next start can find a block of that save that the device doesn't give any more. It goes on with the rest, and an `fsync` then says that this is saved. When the device didn't give the newest root record either at the start after that, a file that was whole on the disk was gone. Now both root records say that this save counts before the `fsync` answers. And a start that can't read the newest root record goes on with the older one when only contents of the last save are wrong. Before, it failed with `EIO` each time.
- f6f61dd: A program that breaks down while it wakes another one, for example because its stack is full, no longer leaves that one waiting for ever. And when it breaks down while it starts another program, that one ends too.
- f736eb6: A program with threads that has broken the memory where a fork saves its stack ends when it forks. Until now a thread other than the first went on forking without end.
- d81bc0c: A tab that is busy no longer keeps a workspace from the other tabs. When the leading tab was hidden or closed, the browser could hand the workspace's lock to a waiting tab whose page was busy at that moment. Until that page had time again, no other tab could open the files, and a tab that came back to its running programs lost them. Only disk Workers ask for that lock now.
- 601d531: A saved volume with a damaged block stays writable when a program deletes a whole file beside it, or makes that file shorter. Until now this could also read the block behind the file's own, and when that one was the damaged one, the volume took no more changes. In the same way, a folder can now be read when only the block behind its last file or behind its own names is damaged. And after a power cut at a certain moment, a volume could open without some files that were whole on the disk, and say nothing of it. It now finds them. When a volume had told that saves were lost and also had a damaged block, files saved right after that could be gone the next time it was opened, or it did not open at all. Now they stay. When only one of the volume's two saved states still has the folders that a page needs to start, it now opens with that one.
- b361d06: A file that a program deletes or changes while another program's sync makes room on a nearly full disk stays that way, also when an earlier power cut had taken a save. The next page that opened the volume could undo the change, although the program had heard that it was saved.
- e99b3d6: A write to an open file whose directory was deleted no longer tells whoever watches the tree above that events were lost.
- bc21696: A start no longer succeeds when the site's data was cleared just before it was over. `filesystem.ready()` then resolved, although the workspace was already gone, and the first call about files failed. It now rejects with `OWNER_LOST`, after `onOwnershipLost` has run with `"storage-lost"`.
- 6cbb35e: Waffle now detects when you clear site data during the first storage check. `dispose()` keeps retrying a refused save while that check is pending. `eraseCorrupt` reports a lock failure to its caller and stops waiting if its disk Worker goes silent.
- 9b60a04: Give a program only zeros when its memory grows on the new kernel, also where another program wrote behind its own end.
- fd6dafc: When a site's data is cleared while a tab is starting, a workspace saved by a new tab stays the one that later tabs open. In Chromium 161 the old tab could make a second, empty file for the same workspace after the clear, and the next tab could open that one, so the saved files seemed to be gone and nobody was told. A start now looks once more whether the site was cleared before it uses an empty file, and a start that finds several files opens the one with data.
- a09e536: A tab that waits for its volume while the site's data is cleared says so. It sometimes said first that its disk Worker had failed, and started another one.
- 985fc4f: The disk Worker writes nothing more to a workspace once Chromium freezes the page. Up to version 160, Chromium could end the process of a page that it froze during a save, together with the page that was opened next. A page that was left closes its file and gives the workspace away before it is frozen, so a tab that waits for it isn't left waiting. A tab that is frozen in the background keeps it. Both save the rest when they go on.
- b28f3a7: A Worker that compiles a program ahead of time closes the program's file without holding up other work. A start that failed cannot close a file the same Worker has opened since. A program that keeps changing the mode of an installed file no longer holds up its removal.
- 340bd79: A closed file watch is let go at once instead of staying in memory until the runtime ends. When a package fails to release what it has, the end of the runtime still stops every program load. A way out to the network that the kernel refuses gives its socket back.
- 7296023: In Node and Bun, the kernel locks files in a folder of the computer itself, and says when no program has one of them open any more, so that it is closed on the computer too. A directory of the folder that a program goes to is closed also when its thread is ended in the middle of that.
- 72d10dc: In Node and Bun, a file that a program had open in a mounted folder of the computer is now closed also when the runtime ends one of its threads just as that thread is about to close it. Before, it could stay open until the whole process ended, and `unmount()` waited for its time limit.
- 8635c67: Resolve paths and the working directory in the command runner for Node, for programs that leave both to the kernel. A path follows its links as on Linux, so `..` behind a link is the directory above the one that the link leads to.
- 33fd465: A command is everything it starts. `kill()`, `deadlineMs` and `onLeaderExit: "stop"` end all of it, also processes in sessions of their own, and `result` waits until the last one has ended. A kill or a deadline is answered at once while the kernel still starts, and a signal sent right after `spawn()` reaches the program. Signals for one command arrive in the order in which they were sent.

  When too many commands run at once, each one that finds no room ends as `start-failed` with `EAGAIN`. A command that ends no longer takes a pipe from one that is just starting.

- 6a152f4: `writeFile` with `ifContent` fails with `EACCES` for a file that the page may write but not read. It compared the contents of such a file before, which told the page what is in it. `remove` with `ifContent` has always done so.
- 0567b8a: When a hidden tab becomes visible and closes immediately, Waffle now saves changes made after the tab returned. If `dispose()` cannot confirm a save, the error names the workspace and the step that failed.
- 23b41e8: A preview whose page stores a cookie with text such as Japanese keeps working. Every request with that cookie failed with 502 before. The server now gets the cookie as UTF-8, as from a browser.
- 8baaec7: `loadProgramPacking()` in `@waffle-os/runtime/tooling` makes the copies of functions that a forked process goes on in when a program is built. Until now the page made them at the first `fork`. A recipe can name the functions that are on the stack in usual forks: `stageProgram` then publishes their copies as `<name>.fork.wasm` and all others as `<name>.fork-rest.wasm`, which a page asks for only when a fork needs them. `stagedProgramFiles()` lists the files.

  A program that is linked with `-pthread`, forks and never starts a thread can be prepared now. It was refused with "threaded fork: Spawn".

- 6342838: A program can't change what it asks for while the kernel reads it: the kernel looks at each argument once and works on its own copy. Many calls that ended the program when the place for their result was outside its memory now give `EFAULT`, as Linux does. These still end it: `accept4`, `recvmsg`, `recvfrom`, and `tty_ioctl` on a pseudoterminal.
- bfc7021: A page asks for the kernel's Wasm file as soon as it starts, and gets it ready while its programs load. It counts the kernel's memory before it takes it, and a start that fails gives it back.
- 98c8f57: A program that somebody brings along counts for the page's memory with all that it needs. The size of its memory is read right for every valid module, and its file counts while it is compiled. A file that is longer than any engine compiles, or than there is room for, fails with `ENOMEM` before it is read. Starting a program from a file copies it once less, and a program may have as many data segments as engines allow.
- 1fbbeed: `runtime.sharedMemory.snapshot()` and `runtime.sharedMemory.check()` work on the new kernel. The snapshot has all shared memory of the page, also that of an ended runtime whose Workers aren't gone yet. `check()` estimates what the kernel would reserve for a program with threads. That can be more or less than the program declares.
- 973f3e6: The kernel keeps `truncate` on the same file across renames and cache eviction attempts, even when the open file table is full.
- d423c51: `filesystem.remove()` and a recursive `unlink` of a folder take a tree away that has up to 16,384 levels, with at most 33 directories open at a time. With more levels both end with `ENOTEMPTY`, and what is left of the tree stays.

  When a directory in the tree becomes a file while `filesystem.remove()` empties the tree, that goes too. The call failed with `ENOTDIR` before.

- 89a8fe9: The kernel now tracks when a command needs input from a stream factory. The first read or poll can open the stream, and commands that ignore stdin leave it unopened.
- 85364de: Let people delete files when their device is full, and save that. Before, the browser refused even the few blocks that a deletion needs, so it stayed in memory, and the files were back after a reload. For this, each volume that programs write to takes about 20 MiB more on the device. They are written once, while nothing else is being saved and the page is visible, and the volume also works where there is no room for them.
- 26cc630: The disk Worker skips inspecting program imports at startup and creates fewer temporary objects when loading a saved directory.
- 7df4a7b: A page that somebody looks at again gets its volume back in time after its disk has failed, also while programs sync again after each error.
- cb7a21d: When the disk Worker is lost while a program holds the kernel's lock, the page takes over its unfinished work as soon as the lock is free.
- d69709c: `runtime.display()` works again: surfaces show pixels, and a command with the option `graphics` can use the graphics card, as can everything it starts. Threaded programs can use it too, and `runtime_gpu.open` opens the next connection after a close.

  When a connection ends, the picture that its program has painted goes and the shared memory of the connection is freed. `dispose()` no longer waits for ever for a display Worker that doesn't answer: after `filesystem.shutdownTimeoutMs` it ends that Worker, saves the files and rejects.

  `display.grant()` and the type `DisplayGraphicsGrant` are gone. Pass a graphics session to a command instead.

- 69b14d5: A download of a release that breaks off no longer spoils the next try. The first try's file could open late and empty what the second one had written.
- 44b0f38: Use `await terminal.closeAndDrain()` on a terminal from `runtime.openTerminal()` to keep the last unread output after a command ends. Use `await command.pid` to get the first process's ID, or `undefined` if the command ended before it got a process.
- 86f7b57: A saved volume with a damaged block stays writable while the runtime deletes the old files of `/tmp`. Until now such a delete could also read the block before the one it needed, and when that one was the damaged one, the volume took no more changes.
- bbdcd76: The first program with threads uses the shared memory that the page has made ahead for it. Before, nothing could use that memory, and the page made a second one.
- 6a152f4: A program that waits with `EPOLLET` hears of each signal of a `signalfd` once, of a periodic timer again only after somebody has read it, looked at it or set it, also of a 0 that is written to an `eventfd` that has a count, and once more of the bytes in a pipe when a writer opens it after there was none, as on Linux. A timer counts further than 32 bits, and `timerfd_settime` refuses a wrong flag or time before it looks for the timer. A change that thousands of `IN_ONESHOT` watches hear of no longer stops the kernel, and an `inotify` with thousands of watches closes faster.
- 5c2a1b4: A Worker gives back the memory of a program that has ended. Before, it kept the whole memory of the last one until it started another program, and counted it as free.
- 44bbe17: A program that maps an empty range of a graphics buffer no longer gets the bytes of one mapping for another. Empty results also no longer use up the room for results, so a program that maps many empty ranges keeps its connection. A shader error with a very long text, or in a shader whose lines end in an unusual line break, no longer ends the connection.
- d72413e: A Worker that has nothing else to do makes two empty memories for the next new programs, so that the first commands of a page need not wait for that. In WebKit it takes milliseconds.
- 765da40: Opening a file of more than 1 MiB with `O_TRUNC` empties exactly that file, also when another program renames, removes or replaces it at the same moment. Before, the renamed file could stay behind cut in the middle, and the file that got its name could lose its contents too.
- 07b29f4: `/tmp` is empty at each start of a runtime with a saved root, and has the mode `01777`. The start doesn't wait until the old files are deleted. Damage in the old `/tmp` no longer stops a start.
- b124ef6: A program with an adapter ends at once when it is killed while the kernel answers one of its system calls, for example with the `kill` that `connect` gets. Before, it could stay in the process list, and after five seconds every program with an adapter in the page ended with it. And while one of these programs is woken again and again, for example by a blocked timer that is always due, the others still get their answers.
- 44ef677: A page now hears of a clear of the site's data also when its disk Worker can't say it any more. In Chromium (159 and 161 at least), the call that closes a file from before a clear may never return. A hidden page that was shown again then got no answer from its disk and no `onOwnershipLost`, and its `dispose()` took about 20 seconds. `eraseCorrupt()` never settled when the clear came right before that call.

  The page now looks itself whether the site was cleared. When that is certain, and its disk Worker has said nothing for a second, it ends that Worker. `onOwnershipLost` then hears `"storage-lost"`, and `eraseCorrupt()` fails with `OWNER_LOST`. A browser that only gives no answer, or that has ended a connection for another reason, ends nothing.

- d72413e: A program's memory ends for the kernel where the program says that it ends. Its memory could have more pages than that, because a larger program had it before or because it was made larger ahead, and then a call took an address behind the end instead of answering `EFAULT`.
- b9ae364: A page that ends the runtime while it is still starting gives all of its memory back. Before, a database connection that opened too late could keep the file system's tables.
- e99b3d6: When the browser ends the Worker of a program with an adapter that is process number 1, the system ends, and `BootedSystem.result` says `init-exited`. The status is SIGKILL, unless the kernel had already recorded how the program ends. Before, `result` stayed open for good.
- 1f3f4df: `dispose()` of a runtime without storage no longer takes a second longer when the browser ends the Worker for large files in that moment. An error of that Worker's start isn't reported any more once the runtime ends.
- df89ed0: Ending a runtime no longer asks the browser which page has which Web Lock. At that question Chromium ends every page of the site that it keeps for going back and that has a lock, and the programs in that page with it.
- 3f32d25: `dispose()` of a runtime without storage no longer says that files were not saved, and no longer takes a second, when it comes in the moment in which the Worker for large files starts. The page ended that Worker while it could have the kernel's lock, and then waited for the lock in vain. Without storage all files are only in memory, so there was nothing to save.
- b62af1c: In Safari, a runtime that has ended no longer stays in memory because a terminal was opened in it. Until now each kept its shared memory, at least 75 MB, and a Worker for as long as the page was open. The same goes for terminals of another tab, and for each response of a preview.
- 18a809a: A language engine that computes lets other programs run. When it asks the kernel whether to stop, with `runtime_proc.signal(0, 4)`, and its turn is over, the other programs of its Worker go first. Before, they stood still until the engine made another call or ended.
- 2ab4cfc: A program that waits with `poll` or another epoll for an epoll no longer sleeps on when the epoll had news before that are gone.
- 5a08761: `workspaces.eraseCorrupt(name)` works on the new kernel. It deletes a volume only when a start would fail on it with `CORRUPT_DISK`, and never because a read failed. If your app has its disk Worker elsewhere, pass the option `workers` here too.

  A start on a volume whose folders for programs are damaged now fails with `CORRUPT_DISK`. Before, it failed with an error that had only a number, and nothing could erase that volume.

  `/dev/ptmx` and the names in `/dev/pts` are in every system, and `/dev/tty` belongs to the group `tty`. A new volume no longer gets an empty `/bin` and `/usr/bin`, so an app can put links there to a system of its own.

- 78b1270: Repairs in how programs wait for events:

  - `epoll_ctl` takes `EPOLLEXCLUSIVE` only where Linux does, and where several errors are true it gives the one that Linux gives. `write` to an `epoll` descriptor fails with `EINVAL` and not with `EBADF`.
  - A watch of a whole tree with `IN_ONESHOT` ends after its first event, also when that event is further down in the tree.
  - `read` of a `signalfd` says which signals a thread of the program sent, and which process sent them.
  - `epoll_pwait` with a timeout of 0 doesn't deliver a signal that only its mask lets in, as on Linux.
  - `timerfd_gettime` never tells more time than is left, also when other threads keep the kernel busy.
  - When `dup2` replaces a descriptor and its Worker is lost in the middle, no file stays open for ever.
  - An `epoll` that watches a socket for errors hears of a reset by the other side, also when that side is watched too.
  - A socket that was watched before its `connect` gets a connection of its own. Before, it could share a buffer with a watch of a socket that was gone, and then its `epoll` said nothing about room.
  - `epoll_wait` tells of a listener of this computer that was shut down, and of room in a local socket that has shut down its writing.

- 857ee12: A program with threads that calls `exec` no longer hangs when the page loses the Worker of a thread that was just forking. A program also begins without the `SIGCHLD` flags of the one before it, a parent that ignores `SIGCHLD` doesn't find it waiting, closing a Unix socket with `SO_LINGER` and no time is not a reset, and `inotify_add_watch` keeps to the directory where the call began, all as on Linux.
- e6b3150: A program that starts is always the file that the kernel has checked. When somebody changed a link or replaced the file at that moment, the kernel could read another file than the one it had looked at. A start whose file is written to while it is read now fails with `ETXTBSY`.
- 5c09814: When the site's disk has failed, `fsync` in a hidden page fails with `EIO` at once. It waited until somebody looked at the page again.
- 03fb689: A program that is prepared when it is built checks for a signal only where it can run on for long: in every loop, once on every circle of calls, and where a large tree of calls hangs under a function. All other functions are entered for free. A `memory.fill` or `memory.copy` of a large part of the memory now ends within a few milliseconds of a signal, where one of 1 GiB used to finish first.

  Rebuild prepared programs with Wafflify revision 8 and `waffleHostInterface` 11. The runtime refuses the receipts of older preparations with `ENOEXEC`.

- 0faac13: A page now also starts when the browser ends the volume's open file while the volume is being opened. Safari does that when its network process restarts. Before, the start failed.
- a9a7eb9: Leaving a page in WebKit no longer loses its last save when the file in the browser's storage has to grow at that moment. The file now grows earlier, while the page can answer.
- 76f6cca: An app that Vite builds with `waffle()` starts a runtime without any file to copy: the runtime's Workers and `wafflify.wasm` come from the app's own build, each when it is needed. Without such a bundler, `createRuntime({ files: "./runtime/" })` says in which folder they lie, together with the list of the system's programs. Before, all of them had to be at the root of the site: a page that has them there now says `files: "/"`. The folder has to be on the page's own origin. `workspaces.eraseCorrupt()` takes the same option. When a Worker's file is missing, the error names its address.
- 0bca6ef: `root.fillPending` now writes staged bytes in both storage modes of `createTestFilesystem`. It previously returned `EIO` even when the size and SHA-256 matched.
- 7b7c969: A handler that brings the contents of a file could see its signal aborted although it had just delivered them. That happened when a program found the file filled before the page had finished with the download. Now a download that has delivered is never stopped, and the next program that wants the file shares it.
- 6a6de1a: In Firefox, a page no longer misses that the site's data was cleared just after its start. An idle page went on as if its files were still there, and other tabs waited for it.
- f429f25: If a page can't start the kernel, the start fails with an error that says why. When the kernel's file is missing or from another version, the error is a `RuntimeFileError` with the file's address.
- 5ab1a86: After a power cut, a tab now makes sure before its first save that what it has read can't go missing in the next one. An `fsync` that went well no longer returns the error of a later save.
- b98ec50: A site opens again when a power cut during its first saves has also taken the length of its file. It starts empty then, because those saves are gone. Before, every start failed with `UNSUPPORTED_FORMAT`, and `workspaces.eraseCorrupt` refused to erase the volume.
- da66427: Signal handlers of a program run one after another, not each inside the one before. A program that got many signals used one more stack for each, until the browser had no more.
- bc21696: The first save of a tab is faster. The flushes that it has to wait for are now made while the tab is idle, so a tab that is closed soon after its first change is more likely to have saved it. A tab that opens in the background makes no such flushes until somebody looks at it.
- dc0d4f4: A fork that fails halfway ends only the program that asked for it. When a program had broken the memory where a fork saves its stack, or the browser had no room for the module that forked processes go on in, other programs in the same Worker could stop for ever. A program that still can go on now hears `ENOMEM` from `fork`.
- f736eb6: A signal handler can call `fork()` and `vfork()`. Until now the call returned -1, and the program then ended with a trap or hung. The child goes on in the handler and can call `exec` or `_exit` there. It can't return from the handler or jump out of it, because the code that the signal interrupted goes on only in the parent. A child that does is ended with `SIGKILL`, and the page's console says why.
- f519dbc: Let a program fork when only memory that nobody uses any more is in the way, and let others run while a program waits for room in memory. A program whose first bytes can't be copied gives its memory back.
- 86f7b57: The kernel now frees a deleted file at once when a signal ends the last program that had it open, also when the runtime sends that signal itself. The file stayed in memory until the next call that frees something.
- 06cae7e: Free the memory of a terminal once when closing it ends the leader of its session at once. The kernel counted it as freed twice.
- dc782bd: When recovery leaves out a save that an earlier mount could see, new files and folders no longer reuse file numbers from that save.
- 4a9edfc: When a site has used up its storage quota, deleting or shortening a file now makes room within a moment. Before, everything that waited to be saved could wait for up to 30 seconds more.
- 6bdce73: Let programs use nearly all of a volume that has reached the browser's storage limit. Before, a program that synced after every small write, as databases do, could be told that the disk was full while up to half of it was still free.
- 23523ba: A volume on which `/etc/hosts`, the machine's number or the time zones have no place still gets the others. Before, the first of them that failed kept out all that came after it.
- 3dd5041: When the call that ends a process is cut off, for example by a full stack, the kernel still finishes the end. The files of the process are closed, and its parent hears of it. The same holds for a process on its way to its next program.

  A program with threads that calls `exec` goes on in another Worker when the one in which the next program was going to begin is lost first.

- d81bc0c: A tab that is hidden just as its disk Worker gets the workspace's lock gives it back. It sometimes kept the lock for as long as it was hidden, and no other tab could open the workspace.
- c707107: A page that is left or hidden while a program removes the file or folder that it changed last now still notes that something is not saved, so the next page can tell of it.
- c0c1fca: A listener of `network().listenLocal()` hears again which program of a process has connected: `accepted` has `generation`, which is 1 for the first program of a process and one more after each `exec`. For process 1 it is the `initImageGeneration` of boot. It belongs to the moment of the `connect`, and a child of `fork` has none until it calls `exec`.

  Opening `/dev/pts/N` after its master was closed says `ENOENT`, as on Linux, and no longer `EIO`.

- 9b0dd75: `scripts/build-wasi-libc.sh` works when it is called through a link, such as `node_modules/@waffle-os/runtime`. Before, it installed nothing and reported success.
- 9b32291: **Programs that were prepared for 0.0.212 or earlier don't start on this runtime**, among them all of `programs-v0.0.43`. If your app installs released programs, stay on 0.0.212 until there is a newer programs release. If you prepare programs yourself, prepare them again with this version. The start of an old program fails with `EIO`. Only the `onLoad` of `installPrograms()` or `registerProgram()` hears the reason, and for programs of `runtime.programs` it is in `runtime.programs.get(name).state.error`.

  The new kernel installs programs: the `programs` option, `runtime.programs`, `installPrograms()`, `defineProgramPackage()` and `registerProgram()` work. A program or script is only loaded when somebody runs or preloads it, all who want it at the same time share one load, and a call installs all of its packages or nothing.

  A program with a `prepared` receipt runs as its build made it, and can fork and have threads. The option `preparedReceipts` does the same for programs that the page writes into files itself.

  `registerProgram()` now creates the file by itself, and releasing the program removes it. A script in `registerProgram()`, launchers and `memoryGroups` throw `NotBuiltYet`.

- 42bdccd: `installRustSdk()` in `@waffle-os/runtime/tooling` installs the Rust SDK from this package, without a checkout of the kernel. It puts `cargo waffle` and everything it needs into a folder of yours. Nothing happens until you call it, and it never writes to the installed package.
- cc25ba0: Mounting through a process's working directory now reports `ENOENT` if the directory was removed and `EBUSY` if another mount hides it. The kernel also rejects invalid job requests and file handles before they can change a process or read an unrelated file.
- e4f3a23: Vite builds now keep the runtime's Worker entry files free of exports. The program Worker no longer exposes its internal operations to other chunks. Program adapters keep their default exports.
- dedd35c: A program that calls `vfork` keeps its memory when its child calls `fork` and is then killed. It went on with the changes of the forked process, or with the memory that it had at its start.
- b1f3daf: Workers can now reuse a program instance after its memory grows by up to 4 MiB. Repeated commands such as `sort` can avoid allocating a new memory and triggering garbage collection in WebKit. The total cache limit stays the same.
- da40ad0: A refused file or symlink replacement no longer expires an older operation. Retrying one of the last 256 committed replacements returns its original version and leaves newer contents in place, including after a restart.
- dc782bd: Keep the warning about unsaved changes when a page closes during `dispose()` and the disk fails before the app hears about it. If local storage has room for a new note but cannot hold its loss marker, keep the previous note and marker together.
- 666943c: A page takes over a workspace after the page that had it was left in the middle of a long write. Chromium froze that page with the workspace's lock, and whoever waited got nothing for up to ten minutes: a tab that followed the leader, or a runtime with `onBusy: "wait"`. The frozen page now says with another lock that it was stopped. Whoever waits asks for that lock every 3 seconds, and Chromium then ends the page. The next owner hears through `onError` when that page had changes that were not saved.
- beb6b54: Repairs in the kernel:

  - A program can catch an error in the middle of a long `read` or `write`, such as the one of a full stack. Its next call no longer goes on in the file of the one that was cut off.
  - A stack that is full just as a call ends no longer loses a wake. Before, whoever waited for what that call had done could sleep on.

- 78b1270: Programs find `/proc` and the mounts of the system, and can wait for a name that the page brings. Process numbers go up to 524,287.
- d1369c6: Repairs in the calls for files and processes:

  - A read or write of nothing fails with `EBADF` or `EISDIR` where a longer one would, as on Linux.
  - `stat` counts the room that a file takes in whole pages of 4 KiB.
  - A program that opens a directory only to list it, as Go and Zig programs do, needs the right to read it, as on Linux.
  - A limit of no descriptors holds.
  - The CPU time of a process counts on after 12 hours.
  - A call that something has woken gets that before a signal handler runs.
  - Programs that share a Worker and wait for the same thing go on in turns.
  - An app that works in a folder with the sticky bit no longer takes other users' files away there.
  - When the page removes a tree by a path that goes through a link, a folder in it that the programs' user may not read fails with `EACCES`, unless it is empty.
  - A range lock that an app waits for in its folder keeps the range from the beginning of the call, whatever happens to the file meanwhile.
  - `posix_spawn` gives a child its signals, session and group in one change.

- 1f3f4df: Sockets behave more like those of Linux:

  - IPv4 and IPv6 are kept apart. A connection or a datagram to `127.0.0.1` no longer reaches a socket that is bound to `::1`, nor one with `IPV6_V6ONLY`, and one to `::1` no longer reaches a socket for IPv4. A server that is bound to `::` still hears both.
  - `recvfrom` tells no sender when the socket was shut down and nothing came.

- 1f3f4df: Terminals behave more like those of Linux:

  - Ctrl-C reaches a program also when nobody reads its output. The signal used to wait until there was room for `^C`. Now the unread output is thrown away.
  - A program that is computing while its terminal closes ends with `SIGHUP` at its next call. That call used to fail with an error first.
  - When several programs or threads read from one terminal, whoever has waited longest gets the next line.
  - A call that a stop from the terminal has interrupted runs the program's handler for `SIGCONT` before it goes on.
  - A long paste goes on as soon as a program has made room for it.

- 6a152f4: A paste of more than 8 KB into a terminal keeps all its keys, and is typed to the end, when the browser ends a Worker while that Worker takes them.
- 64972b0: A signal that comes while a program with several threads starts another one with `exec` is no longer lost: either a handler of the old program begins, or the next program gets the signal. Until now `kill` answered 0, also for SIGKILL, and the next program could run on. The next program also always begins with the signal mask of the thread that called `exec`, and signals that waited for that thread still wait.
- ec9c6b2: A Worker now releases older compiled programs when you run many different files while another one is still compiling. If more than 32 files are compiling at once, the cache shrinks as they finish.
- 7548ad1: The CPU time of a program with JavaScript of its own begins with the program, and `getcwd`, `readlink` and `fd_readdir` take buffers of any size from it.
- 7d3cba5: If the server sends a `kernel-lanes.wasm` that doesn't fit the kernel, a program with an adapter fails with a `RuntimeFileError` that names the file and the cause. The next one asks the server again.
- 7548ad1: A program's own JavaScript gets only the browser functions that are on a list. Everything else in its Worker is closed, also what later browsers add. An adapter can put something of its own in place of these names, a program can revoke only its own `blob:` addresses, and it can report only an end that a process can have.

  `import()` still reaches the network unless the script of that Worker is served with a policy: `Content-Security-Policy: script-src https://site/adapter.js blob: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'`, with the exact addresses of the adapter's files.

- c5aa9a1: A program that runs JavaScript in its Worker's realm can start one that nobody has compiled yet. The start used to hang, because the Worker that compiles it fell asleep. Such a program now also hears a `timerfd` in its event loop in time, and a stop holds it until it goes on.
- 7548ad1: Programs that run JavaScript in their Worker's realm no longer harm each other. One can't keep the Worker that answers their calls from waking up, or fill its memory with signal handlers inside each other. Its process ends when its Worker does, also when the browser says nothing, and when a script throws an object without a text.
- 2908a94: The files of a runtime without storage can have 512 MiB together again, as in 0.0.212. The page keeps them in shared memory as long as they are few and small. When that runs low, it starts the disk Worker, which keeps them in its own memory and gives it back when files go. An app that never uses OPFS therefore needs the file of the disk Worker too.
- 57c66d6: In Node and Bun too, the files of a runtime can have 512 MiB together. When shared memory runs low, the runtime starts one more thread, which keeps them. New files get the memory of deleted ones.
- a3210ae: `dispose()` no longer loses the last changes when a Worker is stopped in the middle of a change to the shared files, for example by a program that computes without end. It ends that Worker, waits until the browser confirms its end, undoes the unfinished change and saves. When `dispose()` fails in several steps, its error names all of them.
- 29e91ea: The kernel frees a deleted file when its last use ends, and cleans up after a Worker that was lost.

  When a Worker is lost, the page now waits as long as it takes to close the files that this Worker had open for itself. It gave up after 10 seconds before, and the Worker's number was lost for good.

- 0650750: Run the handler of a signal that has already come before a program ends or another one takes its place. It was lost.
- eb1b911: Files whose contents or names come later work on the new kernel: `createPending`, `fillPending`, `servePending` and `registerLazyPaths`. `registerLazyPaths` now asks its loader for one missing name after another, from the prefix downwards, instead of once for the whole path.
- cd2a24a: When the page has 1,024 files open already, a program that waits for a late file gets `EMFILE`.
- 4ae92e1: Handle a signal that has already come before a program holds signals back, begins to wait with another mask, or ends a thread. Such a signal could stay unanswered for good.
- 78b1270: A page loads about 10 KB less before its first prompt, in fewer files. The code behind its file calls, and what installs programs, comes when a program has first printed something, or with the first call that needs it.
- 782720a: When the page adds the files of installed programs or others to the tree, it looks at a path and then changes only what it has seen there, so a program that puts something else in its place in between keeps that.
- ddb6c78: End a process once when it has several threads and both ends of its own terminal. The signal for the closed terminal came back to the process that was just ending, and then the whole system could stand still.
- 90920de: The first pipeline of a page takes less time and memory. A shell made one more instance of itself, with 8 MB of memory, for each program that still had to be compiled. If a program of the system can't be compiled for lack of memory, a process that a shell has forked for it is now killed, where `exec` returned an error before.
- 272d278: A page that ended while it was just getting its workspace back could leave the workspace locked for a moment. The next start on it failed with `WORKSPACE_BUSY`. The end now waits until the workspace is free, as it does after every other way to end.
- 8635c67: C programs built with Waffle libc can read the CPU time of their process and thread. They also get the CPU time of the children they waited for. Programs can call `system`, use `inotify`, and start a child in its own session or process group. A program that starts others with `vfork`, such as an interactive shell, keeps its own signal actions.
- 3ff3a04: `linkedSource()` from `@waffle-os/runtime/programs` makes one program of a core and its libraries, each a file of its own. The page loads and joins them when the program first runs. [The guide](https://github.com/waffle-computer/kernel/blob/main/docs/guides/link-libraries.md) shows how to build the parts. It replaces `prepareLinkPlan` and `linkedWorkerHooks`.

  When the page refuses what it has loaded for a program, the start now fails with `EIO` instead of `ENOEXEC`, and the error in `onLoad` has the `code` `"ENOEXEC"`. A shell no longer reads the next load as a script.

- 86f7b57: `readlink` without any room fails with `EINVAL`, and asking for the other side of a terminal that is no master fails with `EIO`, both as on Linux.
- 5bf97d5: `/proc/self/fd/N` leads to the link itself when descriptor `N` was opened on one with `O_PATH | O_NOFOLLOW`. `chmod` of a link in `/proc` fails with `ENOTSUP`, and its owner may set its times. Both were refused with `EPERM` before. All of this is as on Linux.
- 8ee67e2: The page no longer takes the folders of another directory for those of a registered one when somebody swaps the two for a moment. Until its names changed again, programs heard that a file in such a folder is missing, and nobody was asked to bring it.
- db15dc3: Programs built with `wasiBuildConfiguration()`, the CMake toolchain or the Rust SDK keep nothing below the stack pointer any more, where a signal handler could write over it. The C library already protects ordinary locals in such places. This also covers `alloca` and arrays of variable length.
- 6674bcf: When a system call breaks down halfway, for example because the program's stack is full, the program ends, what the call had begun is taken back, and the other programs go on at once. Before, they could wait until the Worker of that program made its next change, and a program that catches every exception could go on with the call half done. A request in JSON to start a program that names no directory now fails with `EINVAL`.
- 96f4f0d: Open a workspace again after the site's data was cleared and the page reloaded, when the browser never ends the old page's disk Worker.
- df89ed0: A page no longer takes a workspace away from another tab when it means its own disk Worker. That could happen when the page was hidden or left while it started, and came back just as the browser ended its old Worker. Then both tabs said that they lead, until one of them was refused the files. The other tab now notices it before it opens a file, and gets in line again.
- df89ed0: A page that Chromium stops while it ends its runtime no longer keeps its workspace from tabs that wait for it, as they do with `onBusy: "wait"` and with workspace presence. That could happen when the page was hidden while it started. The other tabs then waited until somebody looked at that page or closed it. A start that doesn't wait still fails with `WORKSPACE_BUSY`.
- f49f83e: A process that starts another program while its first thread waits for a record lock (`F_SETLKW`) no longer counts as one that waits. Until now another process that waited for its locks could get `EDEADLK`, although nobody waited in a circle.
- aabfa98: A volume opens again after a large file was deleted and the page was hidden and shown several times. It could say that it was damaged, although nothing on it was wrong. What was saved after a missing commit is also kept in such a volume until somebody decides about it.
- afe0a89: A long `read` or `write` stays in the file that it began with, also when another thread puts another file at its descriptor meanwhile, for example with `dup2`. A signal handler runs when such a call is over, as on Linux. If the list of buffers of a `write` becomes empty before the first copy, the call fails with `EFAULT`. If it has copied something by then, it returns the number of bytes.

  When memory is short, a page that the disk brings stays until the call that waits for it has seen it.

- c4a021b: A long read from a pipe or a stream socket copies the bytes once, straight into the program, when the program has one thread and shares its memory with nobody.
- 72937aa: A program of the system image that is brought up to date stays one whole version when somebody renames, links or replaces its file at that moment. `open` with `truncate` and `file.truncate()` cut a long file completely, also while programs keep the file system busy. A path of more than 64 bytes is looked up as it was first read, and a small write whose list of buffers changes during the call fails with `EFAULT`. Growing a file on a full disk fails with `EBADF`, not `EINVAL`, when another thread has put a descriptor of `O_PATH` in its place by then.
- 9e7e388: A long write into an empty pipe or stream socket keeps other programs waiting for less time, because its bytes are copied while nobody has the kernel's lock.
- 46c903d: `eraseCorrupt()` no longer hangs when the site's data is cleared while it reads the damaged volume. In Chromium (159 and 161 at least), the call that closes a file from before a clear may never return. `eraseCorrupt()` now looks whether the site was cleared before it closes the file, and fails with `OWNER_LOST`.

  It also looks right before it removes the file. In Chromium 159 a removal after a clear can delete what a new tab has saved since, and in Firefox `eraseCorrupt()` reported success after a clear.

  A clear between that look and the next call can still do the same as before.

- 0a9a77f: `network().lookup()` works on the new kernel. It finds the addresses of a name as `getaddrinfo` does in a program: `/etc/hosts` first, then whoever `egress.resolve` asks, in the same order and with the same errors.
- 24f3066: Loopback TCP writes no longer hang when the peer has shut down both directions and kept its socket open. A later shutdown after a reset returns `ENOTCONN`.

  Calls on mounted files now retry if another thread closes or replaces the descriptor before the host looks it up. Hard links from a mounted folder report a missing source or an existing destination before the cross-device error.

- dc782bd: If a power cut interrupts the first save after recovery, Waffle still warns the page about missing changes the next time it opens the volume.
- c959a7c: When the disk fails while a page saves, and that page is closed, the next page with the workspace now tells `onError` with a `ChangesLostError` that the last changes are missing. Before, nobody heard of it. When the disk has the changes after all, nothing is told.
- 2d75f11: A page is told that its stored files were lost also when the browser never frees the lock of the Worker that had them. Chromium before 161 can do that after the site's data was cleared. The page then waited for ever.
- b98ec50: The last output of a program whose Worker is lost just then can be seen on its terminal, and makes room for others that print. Before, they could wait for that room for ever.
- 0faac13: A volume that has been in use and has lost both its root records now fails to open with `CORRUPT_DISK`, and its file stays as it is. Before, it opened empty and new files went over the old ones. When a power cut has taken all that a new volume had saved, the page now hears of that also after a large first save.
- b98ec50: On the new kernel, a page can see that it has lost its workspace. `filesystem.state.status` becomes `"failed"`, and every pending or later file call rejects with `OWNER_LOST`. Before, the status stayed `"ready"`, reads went on from memory, and writes failed with `EIO`. A wait for a file lock or for a program's download ends with it too. When a start loses its workspace, the status goes from `"opening"` to `"failed"` and is never `"ready"`, and `ready()` says `OWNER_LOST`.

  A tab of `joinWorkspace()` whose app ends its runtime because of such a loss joins the tab that has the workspace now, or asks for a reload when the site's data was cleared. Before, it left for good without a reason when the app did that in `onOwnershipLost`.

  `ready()` rejects with a `VfsErrnoError` `EIO` when the disk Worker ends by itself before it has opened the workspace. That error had no code.

  When `dispose()` couldn't save all files, its error names the workspace. A watch that is opened while the runtime ends, or later, closes at once. Before, `filesystem.watch()` threw then, and `dispose()` rejected when a hook did that.

- 5b4c566: When the browser ends one of the runtime's Workers, the runtime notices it. The commands in that Worker end with the status 137, `onError` hears of it, and another Worker takes its place. If the next ones end too, or can't be started, the runtime keeps trying, with pauses that grow up to ten seconds. Until now such a command and all that came after it could wait for ever. `onError` also hears of an error that nobody caught in a Worker.
- a841202: `ppoll` and `pselect` without any time always fail with `EINTR` when a signal waits that only their mask lets in. Before, they could answer 0 and leave the signal waiting, if another Worker used the kernel's tables at that moment. `epoll_pwait` with a very short timeout could miss such a signal too.
- b2092a0: The command runner of the program build runs packed programs that need more memory than they have at first. Before, they ended with "function signature mismatch".
- 9c6b943: `runtime.mounts` mounts file systems in memory, `/proc` and `/dev`, and takes them away again. The options `mounts` and `filesystemBudget` say what a runtime starts with and how much its files in memory may take. `/run` and `/dev/shm` are file systems of their own now, so what is in them is gone with the runtime, also when the other files are saved. Beside a saved root, all files in memory together can be 2,048, with 4,096 names; `statfs` tells how many still fit. `filesystem.directoryHandle()` holds a directory open for calls that take one by its number. The saved root is a `diskfs` mount without a `workspace`, and no second workspace can be mounted. `mounts.bind()`, `noexec` and detaching a mount in use are not built yet.
- d0bc157: A program with threads that begins with more than 256 MiB of memory now starts, and may have the maximum that it declares, up to 3.75 GiB. Without room for that it gets its initial size, and without room for that either it does not start. All other programs with threads may have 256 MiB, as before. `admittedMaximumPages` takes only the initial and the declared size now, because the rule is the same with and without threads. A page with a memory budget now refuses a program before its memory is made, and not only afterwards. `fork` in a program with threads fails with `ENOMEM` when there is no room for a second memory, instead of a parent that is killed later; `posix_spawn` needs none. A program that begins with more than 256 MiB has to be prepared again with this version's tools.
- b0924ee: A page now holds 8,192 files and 16,384 rows for names in memory at once. This lets programs list large packages and copy files between large directories that used to fail with `ENOMEM` or `ENOSPC`. The extra rows use about 1 MiB of shared memory per page.
- 910130f: The kernel keeps a relative lock on the same mounted file when another thread replaces the descriptor. A hard link to an occupied name in a mounted folder now reports `EEXIST`.

  When a Worker ends, edge-triggered `epoll` no longer repeats the event of a terminal in which nothing changed. If that Worker had the kernel's lock, one repeat is still possible. CPU times in `/proc` now count every whole tick.

- f5651ba: A runtime ends when the kernel finds that its own tables contradict each other. `onError` hears once which table it was, and which row when there is one, such as `Broken kernel table: entry without child at row 12`. Every waiting and every later call fails with the same error, `dispose()` too, because nobody can say then whether something was unsaved. No new save begins, but one that is already under way can still finish. So before you repeat a change, look at the files that the next page opens. A program that is ended in the middle of a call never causes this.
- f1c272d: `linkat` follows a link when it is asked to, so a program can give the file behind `/proc/self/fd/N` another name. Only the owner of a file may give it another name, or who may read and write it anyway, as on Linux. The kernel notes by which name a file was opened, and `/proc/self/fd/N` then says that one when the file has several, as on Linux. Before, it said any of them.
- 1f3f4df: On the new kernel, Ctrl-C can stop every call that waits while the page brings a file or a name, such as `stat`, `access`, `rename` and `posix_spawn`: a handler without `SA_RESTART` for `SIGINT`, `SIGTERM`, `SIGHUP` or `SIGQUIT` ends the call with `EINTR`. No other signal does so any more, so an `open` goes on when a child ends or a timer goes off.
- cdd3414: Programs on the new kernel find `/etc/hosts`, `/etc/resolv.conf` and `/etc/services`, so `localhost` and the names of common services work. They are ordinary files now: a start adds what is missing, and a file that is there already stays.

  The Worker for a program that runs JavaScript of its own is part of the package. An app can name another place for it with `workers.runner`.

- 6477e39: Say what Linux says for a new link whose name ends in a slash, and compare no contents for such a name.
- 6a152f4: A program that waits with `EPOLLET` for an `epoll` hears of each change there, as on Linux. Before, it could sleep on when the inner `epoll` got more news while it still had some. Asking the inner one, or changing one of its watches that has news, no longer counts as a change.
- 76d39e5: When a page is closed or loaded again before the disk has its last changes, the next page with that workspace says so. Its `onError` gets a `ChangesLostError` that names the workspace and from when to when changes are missing.
- 17493a7: A page that had saved everything and given its workspace to another tab no longer says that changes were lost, when it ends just after it has asked for the workspace again.
- ac827df: A system call that is cut off leaves no mark behind in its Worker, so the next change there begins as if that call had never been. If the call had already made a new file, that is also saved when nothing else is written afterwards.
- f519dbc: When there is no memory for another program, `execve` and `posix_spawn` answer `ENOMEM`, and the program that asked goes on. Before, the new program ended with signal 9. `fork` answers the same when the browser has no memory for a copy. A program that has forked and needs memory of its own waits up to three seconds for some before it ends, and so does one that has moved to another Worker. A program that the browser can't link is refused with `ENOEXEC`.
- 0589d26: The program build accepts a program that leaves all its paths to the kernel. Such a program has no list of preopened folders and doesn't import `runtime_fs.getcwd` unless it calls `getcwd`.
- 86f7b57: `stat` counts only the parts of a file that are there, so `du` and tools that look for sparse files see what they see on Linux. Before, it reported blocks for the holes of a file too, and for the text of a symbolic link.
- f12c52c: The next page now also hears of changes that were lost because the browser ended a page during its last save. That page wrote its note about unsaved changes only after it had waited for the save, for up to 250 ms, and Chromium can end it in between when another tab asks for the same workspace. Now it writes the note right after it has asked for the save, and takes it away if everything is saved while it is still there. A hidden page that gives its storage up does the same, so `ChangesLostError` also tells what a phone has cut off. A page that loses its workspace during its last save, before its app can hear of it, now leaves a note as well. Only a page that is ended before that note is written still loses changes without a word.
- 52f0f5c: A program that runs JavaScript now gets the right terminal calls. `openpty()` no longer makes the new terminal that of the session, so closing it doesn't end the program with SIGHUP, and `tcflush()` and `tcflow()` do what they are asked to instead of failing with EINVAL.
- 62447b4: `/proc` keeps speaking of the same process and the same program, as on Linux:

  - An open file of `/proc/PID` never tells about a later process with that number. Nobody gets the number while such a file is open.
  - `/proc/PID/exe` leads to the file that the program was started from, also when that was `/proc/self/exe`, a descriptor or a link that leads elsewhere by now. As before, a path of more than 216 bytes is cut off and leads nowhere.
  - Where the links of a process lead is only for its user together with its group, and for root.
  - `/proc/PID/cwd` can be read when the directory is gone. It says `/ (deleted)`, as the links of other removed files do.

- 10a3aac: A tab that has a workspace open no longer asks the browser which page has which Web Lock when another tab, which was busy for a while, still says that it leads. At that question Chromium ends every page of the site that it keeps for going back and that has a lock, and the programs in that page with it.
- 0882ad5: This version can't read a workspace that 0.0.169 to 0.0.212 saved with `storage: "opfs"`. A start under its name fails with `UNSUPPORTED_FORMAT`, and so does `workspaces.eraseCorrupt()`. Neither changes the old workspace, so the old version can still open it and copy the files out. Another name works as always. Workspaces of versions before 0.0.169, and those in IndexedDB, are not found, so a start makes an empty one.
- ca37eb5: A page no longer crashes in WebKit when the module of an adapter can't be loaded because the server answers with an HTML page. And a program that starts while its adapter is still loaded ahead asks for the module again when that fails. Before, its start failed too.
- a32a2ec: Two programs that have waited equally long for a Worker start in their order. The second one sometimes came first. A call that waits for the disk stays in the directory where it began, also when the thread that has left that directory ends meanwhile.
- f4446c4: All programs of a page read one clock, also after the computer's clock was set or it slept. `CLOCK_MONOTONIC` doesn't go back from one program to the next, and `CLOCK_REALTIME` follows when somebody sets the clock.

  The first `fork` of a program that the build has not prepared loads `wafflify.wasm`. When that file is missing, cut off or wrong, or doesn't arrive in 45 seconds, `fork` fails with `EIO`, `onError` hears the address and the status once, and the next `fork` tries again. When the Worker that checks large programs is missing, the error names its file.

- b1fd7eb: A page in which many files, connections or terminals change no longer gathers timers that look for the next change.
- 9cd3f58: Count `filesystemBudget.tmpfsBytes` for all mounts in memory together beside a saved root too when it is below 8 MiB. Without a budget the limit there is 512 MiB, not 520. The time zones in `/usr/share/zoneinfo` don't count, so programs can read them with any budget.
- 4020e8b: `/proc/meminfo` reports 4 GiB of memory, as `sysinfo` does.
- e2abcad: `uname` and `/proc/sys/kernel/osrelease` say the same release, `6.18.0-waffle`. `filesystem.stat`, `lookup` and the other calls of the page call the file of a Unix socket a `"socket"`, where they said `"file"`. When the code behind `filesystem.root()` couldn't be downloaded, the next call asks for it again.

  The tool that prepares programs refuses a function that is too large for Safari's optimizing compiler. Its message now names the option of `wasm-opt` that keeps such functions small.

- 3fcd826: The first commands of a page start faster in Firefox. Firefox needs 0.1 to 0.2 ms for each program instance that imports a suspending function, even when it is the same function again, and a program imported dozens of them. All programs of a Worker now share one suspending function behind a WebAssembly function, which costs them nothing to import.
- 6a152f4: A name in `/proc/PID/fd`, `/dev/fd` or `/dev/stdin` works as on Linux also when what is open there has no file:

  - To open a pipe or a terminal that way makes a new open file with flags of its own, for the end that is asked for. Before it was the same open file again, whatever the flags said. A socket says `ENXIO`, and an `eventfd` or a timer `EACCES`.
  - To open one end of a pipe for reading and writing says `EACCES`. Linux allows that.
  - `inotify_add_watch` takes every name in `/proc`, and not only from root. As before it tells nothing of what changes there.
  - `chmod` of a terminal works by the name of a descriptor as it does by the descriptor. Of a pipe it says `EPERM`, as before.

- 1f3f4df: Each program with threads that the page brings from outside is compiled once for all Workers. Before, only the first such program was, and every Worker with a thread of a later one compiled that again.
- 1f3f4df: A page can change the bytes in a `Buffer` as soon as it has given them to `registerProgram`, to `linkedSource`, or to `write` of an open file or a stage. The runtime keeps its own copy, as it did with a `Uint8Array`. A program in a `Buffer` on shared memory can be installed too, and an answer that `egress.resolve` gives in a `Buffer` stays as it was.
- 8d3f94a: The page can have as many files open as a program, 1,024. One more fails with `EMFILE`.
- 1f3f4df: A packed program imports its memory, which the kernel makes for each instance, so no program that the build has packed is rewritten when it starts. Packed programs have format 3 now: build them again with this version's tools. A test that starts a packed file itself gets the memory from `memoryForProgram(bytes)` in `wasi-command.mjs`.
- 62bbce0: The page hears of its network connections and of the files that it watches while a program writes much at once, and not only once the write is over.
- 7c31a58: A FIFO at the path of `readFile` or `writeFile` doesn't stop the file calls of the page. A read is empty, as at a device, and a write fails with `ENOTSUP`, also at a Unix socket.
- 2857585: The page now uses the same open file to check pending contents, read a program image and advance the file position. Reads of cached data still skip the extra file lookup.
- 686ed4f: Every plain file call of the page works on the new kernel: `stat`, `lookup`, `listFiles`, `resolvePath`, `move`, `chmod`, `sync`, `writeFileDurable`, `ifContent` and the state of saving. Behind a link the page can change only what a program can. `readFile` and `readText` of a directory fail with `EISDIR`. `@waffle-os/runtime/testing/filesystem` is back.
- 5554ffd: The page goes on by itself after a call of its own was cut off, for example by a full stack, and the clean-up after it too.

  A read from the disk no longer waits for good when memory is full and the Worker of the thread before it is lost just before it wakes the disk Worker.

  A program that is stopped with `SIGSTOP` in the middle of a read no longer keeps other programs from reading on a full disk.

- 370ebbd: Works around a crash of WebKit, the engine of Safari. It could end the whole page when the runtime ended a Worker that was computing while a message waited in a channel of its own. It has only been seen in tests, whose Workers had more such messages than the runtime's own. Programs that run JavaScript were safe before.
- 582e1b3: When a Worker is shut down, the page waits for the Worker to exit before reusing its number.
- 0bca6ef: A page writing a file in several steps no longer leaves gaps when the disk cache can fit only part of a write.
- 2fd5d4b: A runtime that has ended leaves less behind. One that had watched a file no longer keeps about 77 MB until the page goes. A start whose Web Locks the browser refuses gives back the memory that it had reserved. A Worker that couldn't be told what to do is ended, and all Workers end with their runtime even if its tables are broken. No download begins while a runtime ends.
- 7cc5b5e: A terminal that the page reads by its name, such as `readFile("/dev/pts/0")`, stays free for the session of a program.
- 8825c17: `openTerminal()` and the option `terminal` of a command work on the new kernel. Output that nobody reads stays in the kernel, and the program waits: the page keeps none of it, and nothing wakes the page for it. Keys that find no room wait on the page, at most 64 KiB for each terminal, before the terminal is open as well as after that. Of two commands that start on one terminal at once, the first one gets it, and the other rejects with `EBUSY`.

  A command belongs to its terminal from the call of `spawn` on. If that terminal closes before the program has started, the command rejects, and it never gets the next terminal in its place. If it closes later, the program gets `SIGHUP`. With `terminal: true`, every read of the input says that it is over, whatever the program does with the terminal's settings.

  The page looks after its words with one timer. Before, each look that found something could leave one more behind.

- 855ba96: A program no longer ends with signal 9 because of its own `fork` where `fork` could still answer `ENOMEM`. After the browser has had no memory for some program, `fork` checks before it answers that the parent can go on, also in other Workers. After a minute without a refusal the browser is asked again, and the check ends when it has memory. A program also stays in a Worker that has room for it, instead of moving to one that may have none.
- 7e87243: The internal path and permission checks now accept just the file operations they use. This lets tests check the same rules against directory entries and program calls. The public API and runtime behavior stay the same.
- ecef2bc: The kernel follows a path up to a folder of the computer, the host makes the call there, and a path that leaves the folder again goes on in the kernel. A file opened there has its place in the kernel before the computer makes or empties anything.

  A file of the folder that has two descriptors is closed whole also when the runtime ends a thread that waits for the computer to close the first one.

  A program that closes a file of the folder now hears it from `close` when the computer has lost something that was written before, as on Linux: `EIO`, `ENOSPC` or `EDQUOT`. The file is closed all the same. Until now such an error ended the program's call with an exception. Bun never reports such errors, so there `close` still succeeds.

- 78b1270: Programs can open a descriptor for a process with `runtime_proc.pidfd_open`. `poll` and `epoll` tell when that process has ended, so that a program without threads can wait for its children and for files at the same time.
- 301ed0f: Both ends of an anonymous pipe now share permissions and timestamps, including through links in `/proc/self/fd`. On either end of a pipe or named FIFO, `pread` and `pwrite` now return `ESPIPE`. Programs that run JavaScript alongside WebAssembly now report an out-of-memory error when the browser cannot allocate their startup memory.
- 4e4d0e3: A pipe and a socket belong to the user that made them, as on Linux, also on the new kernel. Until now `fstat` said that they belong to root, so a program could take its own pipe for that of somebody else. A socket without a name has the mode 0777.
- 73b1dd3: The optional Playwright driver now requires Playwright 1.66.1 or later in the 1.x series. Its Chromium build includes a fix for a crash when a Worker ends during a timed `Atomics.waitAsync`.
- 25695b6: `poll` tells a program that asks for `POLLIN` and `POLLRDHUP` together about both. `poll_oneoff` refuses a type or a clock that doesn't exist with `EINVAL` in its event, and tells only of the clocks whose time is over. `clock_time_get` and `clock_res_get` refuse other clocks than the four of WASI. More calls answer `EFAULT` for an address outside the program's memory, and they do it before they change anything: `clock_time_get`, `fd_read`, `fd_seek`, `umask`, `path_readlink`, `tty_openpt` and `tty_open_peer`. Every call with a path does the same when the path is not all inside the memory, where it took the part that was for a shorter name. A deadly signal that only the mask of `ppoll`, `pselect` or `epoll_pwait` kept out ends the program when the call is over.
- 0e48040: A preload of a script fails when its interpreter is missing, where it said that the script was loaded. The error has the `code` `ENOENT`. A load that a removal cuts off rejects with an `AbortError`.
- 25f500f: The disk Worker now links its WebAssembly module while programs download. The page prepares its own instance while the Worker opens the saved volume. Memory-only starts keep their previous order.
- 5701197: At most 64 closed connections to one previewed server still send what the server has not read. One more resets the oldest, which loses what the server has not read, so that sockets stay free for other programs.
- c6a465c: `PreviewRouter.bindHost` refuses the origin of the page that owns the runtime. A preview there could read and delete everything that the page has stored.
- 90c1479: What a previewed server has not read is bounded. The relay answers each data message of a socket with a `pull` when the server has room for it, so a host must accept that message and should wait for it before it sends much more. With 1 MiB waiting, the next write ends the connection. `connect` takes options with a `signal`, and closing a relay drops everything that still waits. `write` returns a promise that settles when the server has room. Whoever wraps a `PreviewServer` or a route must pass on the options of `connect` and `request`, and return the promise of `write`.
- 8b51f25: The kernel now reports `ENOTDIR` when a program tries to unlink a descriptor link such as `/proc/self/fd/3/`. A hard link from the store to a free name in a mounted folder reports `ENOENT` for a trailing slash and `EROFS` for a read-only mount.

  A relative unlock now succeeds if another thread replaces the descriptor while the host resolves the range.

- aa89398: A page can register programs that bring JavaScript of their own. `runtime.registerAdapter(name, module)` names the module, and `registerProgram(path, { adapter: name, ... })` gives its default export to the program. The types are in `@waffle-os/runtime/adapter`. Links to such a program have the adapter too, and a copy, a file in its place or one that somebody has written to has none. When the module can't be loaded, the start fails with `ENOEXEC`, and `onError` says why. In a Vite app with `waffle()`, `import adapter from "./adapter.ts?worker&url"` names the module. Serve the runtime's `runner.js`, which Vite calls `assets/runner-<hash>.js`, with the `Content-Security-Policy` that `docs/guides/program-adapters.md` gives. Without it, the program's own JavaScript can make requests as the page's user, through `import()`.
- e42caef: A page that loads programs from a folder now requests their list before the Worker scripts. The kernel downloads alongside the programs. The page copies each file into memory while the browser computes its hash.
- 318db7f: A page can have a port to each program that brings JavaScript of its own. `registerAdapter(name, module, { connect })` calls `connect({ pid, parentPid, process, parent, port, ended, kill })` before the first instruction of each program that starts with the adapter, and the adapter finds the other end as `lane.port`. `process` and `parent` stand for the process and its parent, also through `exec`, while a number can come again. `ended` is aborted when nothing of the program runs any more, so the program itself writes to no shared memory after that. In WebKit it may never come. `kill()` ends the process whatever it runs by then, and closes the port. On process number 1 it ends the whole system. `runtime.dispose()` closes the ports of all programs that haven't ended. When `connect` throws, the start fails with `ENOEXEC`, and `onError` says why.
- a499194: Programs that a user brings can have threads. The browser prepares such a program before it starts, and only the bytes of the file decide whether it is one of ours. `fork` stays impossible in them and says so. A program that never ends or fills its memory no longer stops the other programs in its Worker. All tables of such a program have 524,288 entries together and count as memory, for each thread, and its module may have 1,000 sections.
- 977422a: Commands can still start when the browser's storage has failed for good, also in a workspace with thousands of files. So a person can look at what is still in memory and copy it out.
- 18000ad: `stageProgram()` accepts programs built by Go. Go's linker writes no maximum for the table and the memory. They now get those of a program from wasm-ld: the table its minimum, and the memory `privateMaximumPages` or 256 MiB. A maximum that the program has stays and is checked as before. A program that grows a table without a maximum is refused, and its producer has to declare one. Go also lists an import once for each package that declares it. `wasm-opt` merges these, and staging takes that for the same program. A function import that comes, goes, changes its type or has two types is refused.
- 7a04f82: In Node and Bun on Linux, `runtime.mounts.mount({ type: "host", hostPath, readOnly: true })` lets programs read a folder of the computer: its files, names and links, and programs in it can start. A link in the folder says a path of the programs' system, so nothing outside the folder can be reached. The page's own file calls answer `ENOTSUP` in the folder for now.
- 80d6dd1: `filesystem.readFile()` of an installed program that nobody has run yet loads the program first, and so does opening it under its second name. `stat()` gives such a program the size from its receipt. Without a receipt it reports `pending: true` until the program is loaded, because nobody knows the size before that.
- 6678d24: A file that arrives while a replacement Worker starts now waits until the Worker can receive it. Failed starts and failed sends no longer leave extra work for shutdown or keep an idle Worker alive.
- 81f7b5a: Waffle now keeps the function indices and copy addresses it validated in a prepared program receipt. If reading a workspace ownership signal throws during startup, Waffle releases the page listeners and shared memory ledger.
- db35228: The kernel now frees deleted files left over from a last close before it reports that a volume is full. A new file, a large write or a deferred file load can use that space immediately.
- 3b5654e: After a save that failed, the next start can find a block of that save that the device doesn't give any more. It tells the page that changes may be missing, and goes on. When the power went in the middle of the very next save, a file that had been saved before could be lost too. Now the start first makes sure that the save it goes on from stays, and only then writes new files.
- bc21696: After a loss that somebody has said they know of, a power cut during the next save can no longer leave a volume that doesn't open.
- 12e1f8f: `createRuntime()` throws a `TypeError` for an option that it doesn't have, and names it. That includes `onProcessAdmission`, `observeOperations`, `hostIdentity`, `processHost` and the Worker factories of 0.0.212, which are gone. `registerAdapter()` refuses a function, because it takes the address of a module.
- d47ff2a: Calls with arguments that can't be right answer as `docs/host-abi.md` and Linux say. Reading or writing no bytes at all is refused where more would be, `clock_nanosleep` refuses times and flags that don't exist, a file's time can't be a given one and the present one at once, and `prlimit` tells a process that isn't there from one that isn't yours.

  `prlimit` keeps all 64 bits of a limit. Before, very large ones came back as 0 or as another number.

- acdf542: A rejected Worker memory report no longer increases the page's allowance for shared memory. A blocking connection waiting for a full listener now reports `ECONNREFUSED` if that listener closes, even when another thread has since set `O_NONBLOCK`.
- 4f28914: `createRuntime` now rejects unsupported program launchers before starting Workers or opening a workspace. A running command's `signal()` rejects with the kernel error when the signal is refused. Signaling a command that has exited still has no effect.
- b506e82: `registerProgram(path, { preload: true, source })` loads and compiles a program before anybody runs it, so its first run doesn't wait for that. Nothing else waits for it either, and if it fails, the first run tries again. `runtime.programs.preload()` compiles the program too, where it only loaded the bytes before.
- db538ae: A stopped Worker host now releases its callbacks and spare fork buffer. When a Worker checks reused instances, it also lets go of comparison instances for programs it has forgotten.
- d0020ca: A copy of a program in a saved workspace still runs, and forks, after the site has moved to a newer build of that program. The page remembers which programs it has vouched for. When a copy is for another version of the runtime, `onError` now says that it has to be installed again.
- 8ee67e2: Emptying a directory, with `filesystem.remove()` or a recursive `unlink` of a folder, never takes files out of a volume that is mounted in it or comes there meanwhile. Until now that could happen: a volume was mounted on a directory in the tree while it was being removed, or a program renamed a directory above the tree. The caller heard `EBUSY`, and files of the volume were gone.

  Both calls answer `true` only when they have removed the directory themselves. When a program had moved it away for a moment, they said `true` although it was still there. They answer `false` when nothing has the name in the end.

  `filesystem.remove()` stays with the directory that it has found first. When another one got its name meanwhile, as with `mv out out.old; mv out.new out`, one call emptied both. Now it fails with `ESTALE`, or with `EXDEV` when the other one is on another volume, and the other one stays.

  A recursive `unlink` of a folder ends with `ENOTEMPTY` when a program keeps adding names, where it went on for as long as they came. A folder that somebody has removed answers `EINVAL` when it is to remove itself.

- 11591db: Tell the whole time that is left when a signal ends a `clock_nanosleep`. It could be one nanosecond short.
- 62a69cf: When startup skips an incomplete save and cannot read part of the previous save, Waffle now warns the page that changes may be missing. The warning gives the time before the affected save.
- 1bf6530: A page that reaches its terminal limit can close a terminal and immediately open another. Previously, the next open could fail with `ENOSPC` if another worker held the kernel lock during the close.
- cb39166: A new command that gets the process number of an ended one can no longer use that command's graphics session, find its open graphics connection or get its exit status. A graphics message that a killed program sent before its end no longer opens or closes the connection of the new one. Signals to the ended command don't reach the new one, and the ended command finishes.
- a1de6f9: `access` and `faccessat` ask for the right to read and to write as well, and not only for the right to run a file. So `test -w /etc/services` says no. Root may do everything but start a file that nobody may start.

  `/proc` shows programs only, and not what the page itself has in the kernel. The last process number in `/proc/loadavg` and the count in `/proc/stat` no longer go down when a process ends.

- bc21696: On a full device, a write right after a start waits for the room that the old files in `/tmp` give back. It could fail with "No space left" while that room was only a few flushes away.
- 9727812: When the page can start Workers again after a failed start, waiting programs hear of it before the first new Worker is made. Sometimes they heard of it up to a quarter of a second later, and shared a busy Worker although a new one was on its way.
- a90f457: A tab whose start could not read one of the volume's two root records for a moment knows its own volume again when it comes back from the background or the browser has ended its file. It used to take the volume for one that another tab had written to, and stopped saving until it was loaded again.
- 311d4f2: `filesystem.root()` works on the new kernel: folders that no path and no link leads out of, open files, locks that programs share, and files and links that are replaced in one step. A program that swaps a directory for a link at any moment can't lead the page to a file of the system.

  A replaced file has a receipt that survives a crash, so a page can ask with `reconcile()` whether its last request got through, or make it again. A `RevisionReader` fails with `ESTALE` once its file has changed, because the kernel keeps no old bytes. `replaceContent`, `watch`, `FileStage.seal` and `rename` with `exchange` aren't built yet.

- 59c8a60: A page can have 1,024 files open below its folders of `filesystem.root()`, and one more is `EMFILE`. A path has at most 4,095 bytes.
- 98f1ec9: `createRuntime()` works in Node 26 and in Bun, without a page and without any option. It starts its Workers as threads, and `dispose()` waits until all of them have ended. `nodeWorkers()` and `waitStatus` are gone: a command's `exit` has its `status`.
- 2641887: The program verifier can check a private command against an explicit memory maximum in Wasm pages. It still expects 256 MiB by default. The Rust SDK uses this check for commands built with `--max-memory`.
- 30a4108: The kernel now handles the page's process from creation through shutdown. A busy lock makes the page retry. If it cannot start a program or handle a pipe, the error names the operation.
- d85703b: File watches try a busy read again. A terminal keeps its final output before a hangup.
- 0faac13: When a program opens a file with `O_SYNC` or `O_DSYNC`, each write to it now returns once the bytes are saved, and fails when they could not be. Before, the flags did nothing. `statfs` and `statvfs` now say how much room the volume has, instead of the same numbers each time, and `fstatfs` and `fstatvfs` work for open files.
- b99dcb5: What a program writes while a hidden tab saves for the last time is now saved by a second save, before another tab gets the workspace. The second save starts only if the first one succeeded and took less than 125 ms. Until now such a change stayed in the hidden tab's memory, and was lost if the browser ended that tab or another one changed the workspace. That can still happen to what a program writes during the second save.
- 26b9b43: In Safari, programs go on reading files while the page is busy. They also go on saving, for up to a second and as long as the volume's file has room. Before, they stood still until the page had time. A volume also stays open when the browser's storage restarts at such a moment and the file is opened again.
- 5e34590: After a save that failed, the next start writes that save again. When the device didn't give a part of it at the first look, that part was left out, and `fsync` still said that all was saved. A power cut could lose it then. The start asks for it up to three times now, and when that doesn't help, the page hears that changes may be missing.

  When the browser ends the open file in the middle of a save and a part of that save can't be read back, `fsync` now fails with `EIO` until it can.

- ada7d87: After a power cut, a second interruption during recovery could silently undo a saved change. Waffle now preserves the log entry that proves the save until both root records confirm it. It also checks an unreadable root record again before clearing the log.
- 048a414: `dispose()` rejects when a program has written something that is lost with the page, also when the page had given its volume to another tab before. Until now it answered as if everything had been saved. A page whose programs only finished deleting files after the last save doesn't count as unsaved any more.
- c56eaf9: Removing an installed script waits for one that still runs, also when a link leads to its interpreter.
- 365ace5: After a power cut that takes the last writes, a new volume in the browser's storage opens again, and a file can't become unreadable any more because a save that never finished counts. A nearly full disk no longer refuses a write for which it has room a moment later.
- 0a9a77f: `runtime.network()` shows the servers of programs on the new kernel. `getListenerSnapshot()` says which ports there are, and the process and the command that each belongs to. `subscribeListeners()` tells of changes, and `resolveListener()` leads to one server, for a preview. When a server ends and a child keeps its port, the child is the owner from then on.
- 0d21994: `runtime.network().listenLocal()` works on the new kernel. It puts a Unix socket into the file tree, and a service of the page answers the programs that connect to it. It carries bytes. Files and pipes can't go through it yet.
- c365588: In WebKit, a thread that begins while another one makes the memory larger always learns the real size.
- a499194: Programs that compute share a Worker fairly, however many there are, and the time that each of them has run is right.
- 884d0bc: An alarm from `alarm` or `setitimer` now belongs to the whole process, as on Linux. Every thread can read and stop it, and it still rings after the thread that set it has ended or another thread has started the next program with `exec`. Until now each thread had an alarm of its own, which was lost with it.

  A program that runs behind a lane now hears its alarm while it waits and while it computes.

  An interval from `setitimer` keeps its beat: 10 ms for 2 seconds ring about 200 times.

- 66ec1ed: Share table readers and lock waits across the kernel and its Workers. Writers release the lock between steps without an extra delay. The page publishes shared memory limits directly.
- 58f1de8: Disk Workers share the page's lock and recovery rules, including how to finish an interrupted update and notify callers when storage fails.
- 56520a3: `RemoteTerminal.output` now yields `TerminalFrame` objects. Apply each frame's grid, then write its bytes. A new or lagging view can restore the leader's emulator state when `shareTerminal` supplies a `checkpoint` and `joinWorkspace` names a matching `terminalFormat`. Otherwise `isCut` marks a fresh screen with recent output. After applying a frame with `isCurrent`, the view has all output and resizes through the leader’s reply. The leader receives effective resizes through `local.onSize`.

  Keep the grant until `shared.settled` resolves. Readers can drain final output after a normal end. Removing or changing the grant fails the stream with `EACCES`, and losing the leader fails it with `EPIPE`.

- 03f1471: Shared memory budgets now count the kernel's tables and threaded programs under the shared WebAssembly memory setting. Changing a descriptor to nonblocking no longer ends an eventfd, timerfd, signalfd or socket read when another reader gets the data first. Long socket writes also keep waiting for room, while each new number in an eventfd `writev` checks the flag again.
- 7d3cba5: If you build the runtime's files into a folder for `createRuntime({ files })`, copy `kernel/core/kernel.wasm` and `kernel/core/kernel-lanes.wasm` from the package into it too. With `waffle()`, Vite adds both by itself.
- b98ec50: A command that has waited or has just begun goes before programs that have used up their turn, so scripts stay quick beside many programs that compute in the same Worker.
- 620f700: Let a program that has computed for a while give way after 1 ms instead of 4 while a program that only needs a moment waits in the same Worker. A sleeping program now also goes on when its time comes, and not some milliseconds later.
- 83b0a01: Programs can pass large blocks through pipes and local stream sockets faster in WebKit. The browser saves a shorter WebAssembly stack each time the reader or writer has to wait.
- 357db1a: `sigtimedwait` and `sigwaitinfo` say correctly whether a signal came from a thread of the program or was sent to the whole process. They repeated what was true of the last signal that a handler got.
- 441b5e3: A signal for a whole process group also reaches a child that one of its processes is making at that moment, as on Linux. Before, `fork` could finish after the signal had come, and its child went on without it: after Ctrl-C, or a `kill` of a pipeline, one command could stay behind and its parent waited forever. When such a signal ends the parent, `fork` makes no child any more. A program that is killed while it starts another one with `posix_spawn` ends there. Before, it could go on for a moment with the error `EAGAIN`, and print it.
- 3a96382: A start no longer waits for ever for something that never comes. A Worker that stays silent for 20 seconds, as one that the browser has ended does, is replaced by another one. If the server sends nothing for 20 seconds, the start fails with a `RuntimeFileError`. A slow download of the programs has as long as it needs. A start that has failed gives its memory back.
- ee272d1: In Chromium, the first visit of a site shows its prompt about 30 ms earlier. The browser writes a new site to its disk before it gives it the first lock, and the page now has it do that while the programs load.
- 39931f1: A packed program has the size of each of its files of copies for `fork` beside the SHA-256, so a page stops reading a file that is longer.

  When a download for `fork` fails, the page closes the connection. Before, a wrong answer that its server never ended stayed open.

  A Worker that can't be sent the file for its `fork`, nor that there is no memory for it, doesn't keep the Workers after it from their answers. The page's `onError` hears of it.

- dff03f8: Loading a large program takes less memory in the page. The buffer for a download has the size that the server says, and only the program's own bytes go to the Worker.
- 88ffb0b: A loopback TCP connection can complete after a nonblocking call or a send timeout finds a full accept queue. A second nonblocking connect reports `EALREADY` while it waits. Socket descriptors also keep their own mode and timestamps across `dup` and `fork`, independently of a bound Unix path.
- 84e1581: The kernel can close or shut down a full listener even when many processes are polling all its clients. Every waiting process wakes and edge-triggered watches report the reset once.
- d10d356: End a runtime, and remove a program, also when the program's `source` function never answers. The function now gets an `AbortSignal`, which is aborted at that moment, and what it answers later is dropped.
- 32592d0: `posix_spawn` can start a program in a new session or in another process group, once the program is built with a C library that asks for it. An open action of `posix_spawn` follows all flags of `open` now. Before, one with `O_PATH` could empty or make a file, and `O_NOFOLLOW` followed the link. When `posix_spawnp` finds no program along `PATH`, it reports the error that Linux reports: a file as the first entry no longer hides that the command is missing. It also goes on to the next entry after a script whose interpreter is missing or may not run.
- b98ec50: When `posix_spawn` breaks down right after it has made the child, for example because the caller's stack is full, the child ends with the caller. Before, its process number stayed in use. The same holds when a child that could not start has to be taken back and that breaks down.
- b61a7b8: A program whose download failed can be started again. Before, a Worker kept the failed download, and every later start of that program there failed too.

  The kernel can also start a command in one step, end all processes that came of it, and say why its program could not begin.

- 43ecac4: `createRuntime()` on the new kernel reads its options for the start, the saved volume and the Workers. A second page on the same volume is told `WORKSPACE_BUSY`, or waits if it asked to. A hidden page that the browser may stop lends its volume to others, and `onOwnershipLost` says when it lost it. A start fails with `StorageUnavailableError` when the browser denies storage or locks, and with `EIO` or `ENOSPC` when the disk fails. `dispose()` gives up a disk that hangs after `shutdownTimeoutMs`, and leaves no Worker, timer or shared memory behind.
- ae4d225: A program starts even if the Worker that has just compiled it ends at that moment, for example because the browser is short of memory. Before, it could wait for good, and so did whoever read its output. If its file is gone or has other content by then, the program ends as if killed.
- 63ebf6e: `createRuntime()` starts a new kernel, written in Rust, and the old process and file code is gone. Programs, pipes, `fork`, signals, `runtime.run()`, commands with streams, workspaces in memory or OPFS, and reading, writing and watching files work. Most calls that the new kernel doesn't have yet throw `NotBuiltYet` with their name. `runtime.audio()` and `runtime.media()` are among them, so an app that plays or records sound, or uses the browser's coders, has to stay on 0.0.212. `docs/status.md` lists more of them.

  Programs that were prepared for 0.0.212 or earlier don't start on it, among them all of `programs-v0.0.43`, so an app that installs released programs has to stay on 0.0.212 until there is a newer programs release.

  With `waffle()`, Vite builds the runtime's Workers and Wasm files into your app. Publish the whole build. `docs/guides/bundlers.md` says what other bundlers need.

  These are gone for good: host commands, cooperative modules, `runtime.processes()`, `workspaces` except `eraseCorrupt()`, `connectRuntimeView()`, and the package entries for Node, storage tests and the old kernel's Workers. For terminal sharing across tabs, use `joinWorkspace()` with `lease.serve()`. The old filesystem view has no direct replacement.

- 5e9bcf3: A program that can't work is refused with `ENOEXEC` when it starts, and whoever starts it hears of that: one that imports what nobody has or imports it with another type, and one without a `_start` that takes and returns nothing. Before, it began, and ended with an error later.

  The first line of a script is read as Linux reads it. Only the first 256 bytes count, a path that could go on behind them isn't used, and a zero byte ends the path and the argument. A carriage return ends neither of them. So a script with line ends from Windows asks for an interpreter whose name ends with one, and fails with `ENOENT`, as on Linux.

  A program that the page replaces while another Worker starts it can be started again afterwards. That Worker could refuse the new one until the page was loaded again.

  A large program that was killed just before its check began no longer keeps that check busy, and other large programs don't wait for it.

- d3d1c6d: Programs that a page starts at the same moment get Workers of their own. The first Worker used to take all of them at once, so four programs that compute often shared one Worker for as long as they ran. A Worker whose program has ended also takes the next one that waits at once, instead of up to 4 ms later.
- 654c604: The report about a system that hangs also has the wait status of each process.
- ee67812: After the browser has had no memory for some program, a forked child and a program that is about to start stay in the Worker that has reserved memory for them. They could move to another Worker before, and end there with signal 9 when the browser had none. A Worker now also tells the others that the browser had no memory when it could help itself, and always hears it from them, so `fork` answers `ENOMEM` there too.
- 4ca72dc: A parent hears that its child has stopped only when none of the child's threads runs any more. Until now `waitpid` could report the stop while the child still wrote a line, from a thread in another Worker or because it had just been woken. A program that is stopped before it begins no longer makes its first call either.
- 04408fe: When a runtime is disposed while its programs are being hashed, the kernel is being compiled or a script of it is on its way, no timer of that load goes on after `dispose()`. A module for programs with an adapter that is on its way then is no longer downloaded.
- e2895c9: A Worker that was told to stop does nothing more when a program's call finds that out.
- ed64822: A Worker that has stopped taking part in the kernel gives up its wait for others and its rest timer at once. They kept the shared tables and the memories of its programs.
- ede4dd3: The kernel can finish a long pipe or stream socket write without resuming the program at every wake. A socket read using `MSG_WAITALL` can do the same while waiting for more data.
- c37fde8: A command never reads the input of the next one or closes its pipe. A page can transfer an empty output of a command; before, every later command that printed something then failed, until the page was loaded again.

  When more commands start at once than there is room for, as many run as fit, and the others end with `EAGAIN`. `ENOMEM` says that the arguments and the environment would never fit, or that the browser has no memory left.

  A command that writes or reads without a pause leaves the page its turns, also when `onChunk` transfers its chunks. After the first failure no output callback of that command is called again.

  An input stream that isn't read to its end is cancelled once, as soon as nobody can read from it any more, also when the program never began. When `stdin` bytes or a chunk of a stream are transferred or shrunk before the program has all of them, the command fails with a `TypeError`. Before, the program got less and the command succeeded.

- 7d3cba5: A program that is ended in the middle of `fsync` or `sync` can no longer leave the disk Worker asleep. What other programs changed afterwards was then not saved until one of them asked for it.
- 9ff2d93: Tabs that share a workspace agree sooner on who has it. A tab that you leave while its runtime starts gives the workspace up, also when it is set to keep it. A tab that you look at only for a moment no longer waits in line for the workspace after you have left it. And a tab that you come back to while it is still saving keeps the workspace, where before two tabs could say for up to two seconds that they lead. Tabs that follow no longer go back to the last leader when its page was busy and answers late.

  A program can still change something while its hidden tab saves for the last time before it gives the workspace up. If you come back to the tab, leave it once more or close it in that moment, that change is now saved too. Before, it could be lost. If the tab only stays hidden, the change stays in its memory, as before: it is saved when you come back, unless another tab has written to the workspace by then, and it is lost if the browser ends the tab first.

  `presence.leave()` rejects with `OWNER_LOST` when its runtime could not save every file. It resolved before, and only the page's error handler heard of the loss.

- a4a59f0: `joinWorkspace()` works on the new kernel. The first visible tab runs the workspace, and the others follow it. When it closes, crashes or parks, one of them starts from what is saved. The first start of a workspace no longer waits a second, and `PresenceWait.OldPage` is gone. A tab that still has an older version of Waffle open doesn't join the new ones, because the kernel before this one has its own locks and files.
- 3aaab58: `shareTerminal()` and `lease.serve()` work on the new kernel, so a tab that follows can show the leading tab's terminals and type into them. A tab that is hidden for a while goes on where it was instead of starting its screen anew, and one that is slow starts anew much less often, because 1 MiB of output is kept once another tab has shown a terminal. `shareTerminal()` takes the terminals of a system that `boot()` started: its console, and those of `openTerminal()`. An app that grants a terminal it can't share now hears of it through its page's `error` event.
- 7d3cba5: `createTestFilesystem()` uses the kernel of the package in Bun and Node. Each filesystem has its own memory, and all of them share the compiled kernel.
- 5140abe: `createTestFilesystem()` now starts in Node in both memory and disk modes. Previously it threw `ReferenceError: reportError is not defined` before returning a filesystem.
- f423617: The SDK command runner can run shared-memory WebAssembly programs with threads under Node and Bun on Linux. Pass one `--dir GUEST=HOST` covering the executable and its files. Build tools can read inputs and write generated files directly in that directory.

  Pass a function that returns a readable stream as a command's `stdin` to open it on the first read or check for readable data. The SDK uses this to leave the caller's input untouched when a build tool never asks for it.

- dc782bd: If the last save lost file contents, `SavesLost.since` now reports the time of the last change before that save. This also applies when Waffle first detects the loss while saving again.
- 0cd4335: End `ppoll` and `epoll_pwait` with a mask when their time is up, also while the program leaves a signal for later. They waited for good.

  A read or write of no bytes may name any address, as on Linux, and no longer fails with `EFAULT`. When a signal ends a very long sleep, the time that is left is never negative.

- ada7d87: When startup cannot read the last save's contents and a root or log record, the warning now gives the time before that save. An unknown time no longer suggests that every file was lost. New files also skip numbers that an earlier mount may have used.
- 37b7b67: `timerfd_gettime` and `timerfd_settime` no longer say that a periodic timer has no time left when a tick falls exactly into the call.
- e25cec9: A Worker that was told to stop gives the lock back in every place where it can still win it, and changes nothing.
- 92fdbc3: A volume still opens when two power cuts follow each other closely. The first one had left a gap in what was saved, the next tab was closed in the middle of its first save, and the second one came while another tab was making its own first save. Until now the runtime could then refuse the volume as corrupt.
- a90f457: A program's earlier write to a large file can no longer be lost when the browser ends the volume's file in the middle of a save, as Safari does when its network process restarts. Until the next save had gone through, such a file could show old contents or fail with `EIO`. When a program changed part of a page in that time, the old rest of the page was saved with it, and `fsync` answered that all was well. When a save fails for good because the volume is damaged, a file that it could not write completely now fails with `EIO` instead of showing old contents, and all other files can still be read.
- 459584e: `dispose()` tries again when the disk refuses the last save, until shortly before `filesystem.shutdownTimeoutMs` is over. Until now one refusal at that moment lost what wasn't saved yet, also when there was room again a moment later. With a disk that stays full, `dispose()` takes nearly that long before it rejects. A page that is hidden or left meanwhile still gives its workspace to other tabs at once. When the site's data is cleared meanwhile, `dispose()` stops trying and rejects. A flush that fails is final, as before.

  With a `shutdownTimeoutMs` of 100 ms or less, `dispose()` no longer gives up a disk that is saving in many short steps.

  When the browser has ended the Worker that writes the disk, `dispose()` and a start that is given up no longer wait for it for the whole `shutdownTimeoutMs`.

- d0d28e9: While one program writes much at once, other programs and the page no longer wait until the whole write is over. They have their turn between two steps of it.

  A lock on a file, and a file that `epoll` watches, stay as they were when the program that changes them is ended in the middle of the change.

- 7b7c969: In rare cases two new files could share their contents: what a program wrote to one of them was then in the other too. This could also happen to saved files, and nothing reported an error. It took one of three things just before:

  - One program deleted or replaced a file whose contents were still loading, while another program asked for it. This could also stop the whole runtime with "Broken kernel table: unreadable inode". Now the other program looks again and finds the new file, or none.
  - In Node, a mounted folder of the computer was unmounted while a program opened a file in it. Now the program hears that the folder is gone (`ENOENT`).
  - The names of a directory came from the disk and were given back at once, for example because the tables were full, while the page took hold of a file there that was still loading. Now the page waits until the names are there.

  The kernel also looks out for this itself now. If a new file, or one that is being opened, is about to get a place in its tables that is still in use, it stops with a message instead. Places for names and for the pages of contents have no such check. And when it can't read a file, the message says why: "free inode" or "unfinished inode".

- 7eca7d6: A program that imports a table or global with a typed reference is no longer refused or given a wrong memory size. Waffle now reads past the whole type to the memory import behind it.
- 1f3d6e7: `SO_PEERCRED` now reports the process that called `listen`, `connect` or `socketpair`, with the same user and group IDs as `getuid` and `getgid`. The saved identity survives a fork or the other process exiting.
- 2000adf: When a disk can't read one of the two records that a saved volume starts from, and the way by the other one has lost files, the volume now looks again and stays closed until the record can be read. Until now it opened without those files, and the next save wrote over the record that still led to them. When nothing seems to be missing, it opens as before, but the first save asks for that record once more. If it can be read by then and is newer, the save leaves it alone and the page opens the volume anew. And after a loss, when the disk couldn't read a block of an earlier try to go on, saves from that try could come back later and take the place of newer ones, or saving stopped for good. Now neither happens. What was in the old `/tmp` is freed also when the disk gave its entry only at a second try. Until now that room was lost for good.
- 6a152f4: Open a volume also when the device can't read one block of it, wherever the rest says enough: one of the two records it begins with, unused parts of its log, or contents of the last commit. When that block could have told of missing changes, the page hears once that some may be missing. Before, no file could be opened any more. When a volume still can't be opened because of the device, the start fails with `EIO`, and never with `CORRUPT_DISK`, so nothing offers to erase it.
- 0504b50: A call that waits ends or goes on as the host ABI says when a signal comes that no handler takes. A program without `__waffle_signal_dispatch` gets `EINTR`, and when a dispatcher leaves the signal for later, the call waits on. Other programs of the same Worker always get their turn meanwhile.
- 88ba5f4: Prepare programs that are built with WebAssembly vector instructions (`simd128`).
- d08f39f: TypeScript projects with `verbatimModuleSyntax` can import the runtime and its filesystem test helper without TS1484 errors.
- a111c1f: Programs that a page starts together also get Workers of their own when these take longer than 100 ms to start, as they mostly do in Firefox and Safari. Until now a program that had waited for so long went to a Worker that was already busy. Now it waits up to a second for one that is on its way, but not after its start has failed.
- 6280bab: Wake a signal handler that waits, for example in `raise`, while its thread was waiting for something else. It could hang for good.
- f6f61dd: A program that another Worker sends is no longer lost when it has to wait for memory or for the compiler, or is stopped before it begins, while the stack of another one is nearly full. It waited for ever then, and so did whoever waited for it. A command that the page starts at such a moment no longer ends with `ENOMEM` although there is memory.
- 740218f: Waits end when they should:

  - `poll`, `epoll_wait`, `sigtimedwait` and waits on a futex no longer end a little before their time, and a limit below a microsecond is no longer taken for none.
  - `sigsuspend`, `ppoll` and `epoll_pwait` don't begin to wait when a signal handler has just canceled the thread. A program in a Worker of its own slept for good there.
  - A read of a saved file that isn't in memory yet brings one whole file, also when another thread puts a different one at the same descriptor.
  - Opening a device that has no driver fails with `ENXIO`, as on Linux.

- fcc210c: An `epoll` that watches a timerfd no longer changes when other timerfds are due. With many of them, one could ring hours too early. An `epoll` that watches a signalfd now also hears of a new mask of that signalfd when the mask of another one was changed before.
- fdf30d3: `filesystem.watch()` keeps its events when an error comes in the middle of taking them, and a watch no longer ends when the last other watch of the same file is closed while it is being opened. After an error the page goes on looking for changes by itself.

  After `kill()`, `deadlineMs` or `onLeaderExit: "stop"` a command's `result` comes with the output that is there, also when a program outside the command keeps that output open. With `terminal: true` too: any program can open such a terminal by its name.

- d79e0aa: The option `networkEgress` of `run()` and `spawn()` works on the new kernel. The programs of the command reach other computers through its `connect`, and find names through its `resolve`. Other commands don't.
- f4d11c7: If the file for a child's pending FIFO open is gone, the parent gets a bad descriptor error.
- 6a152f4: A page whose Workers load a script from another build of the runtime now says so and asks for a reload, instead of starting with a Worker that reads the shared memory wrongly. This happens when a site gets new files while the page is open.
- c858f03: A Worker skips compiling a program ahead of time if the file changes, the lock is busy or opening it would leave no free file handle. A new read can retry after a previous Worker left a disk error unread. The first start can still compile it.
- 02e504c: A runtime starts sooner on the new kernel. Its disk Worker and its first Worker for programs load while the page loads the rest of the runtime. Before, each of them began only when the one before was ready.

  `createRuntime()` on a page without cross-origin isolation throws `Page runtime requires SharedArrayBuffer and cross-origin isolation` again. Such a page got a runtime whose calls failed later, and couldn't make another one.

- 0b1896f: In Node and Bun on Linux, programs can also change a folder of the computer that is mounted without `readOnly`: they write, make, rename and remove files, directories and links, set modes and dates, and lock files against each other. What they change is changed on the computer. They never give a file there the setuid or setgid bit, and make no FIFOs or sockets.
- 2ff7f29: After a page comes back whose last save was cut off, a `sync` no longer takes minutes on a disk that needs long for each write. What that save had written goes to the disk once more, and it went there in single blocks of 4 KiB. Now it goes in pieces of up to 1 MiB, as in the first save. The same holds after a browser has restarted its storage in the middle of a save. On an ordinary disk both take a fraction of a second.
- 0eebd05: A program that writes when there is little room gets what Linux gives it:

  - A long write waits until the disk has made room, or fails with `ENOSPC` when the disk takes nothing more.
  - A write of any size into a volume that is almost full writes the part that fits.
  - A write over pages that are there already needs no room for them.

  Reads of 4 KiB and more from a file are faster too.

## 0.0.212

### Patch Changes

- 888162a: Only the browser now checks the code that the runtime builds for a program's first `fork`. The runtime no longer checks it before, so `wafflify.wasm` is smaller and the first fork of a large program is faster. If the browser refuses the code, `fork` fails with `EIO` and `onError` receives an error named `CompanionRefusedError` with the browser's message.
- 215ddeb: `workspaces.list()`, `workspaces.open()` and a runtime start no longer fail with `CORRUPT_DISK` when another tab makes the site's first workspace at the same moment. Apparent catalog damage is reported only once a second read, which holds the catalog's lock, finds it too. A tab from before the site's data was cleared can still get the error from `list()` and `open()` in Chromium, until it reloads.

  `workspaces.remove()` now also removes a listed workspace whose files are gone. Safari could leave one behind when it suspended a tab during `workspaces.create()`, and only clearing the site's data got rid of it. Once a tab knows that it lost the catalog's lock that way, it also stops before its next catalog write.

- e9f2a2d: Let `runtime.dispose()` succeed while a program is still waiting for a free Worker slot. It used to reject and leave the program owned.
- a91f01f: Let Firefox free a page after a reload. An unfinished wait on shared memory kept every page a tab had shown in memory, about 60 MB each for the Waffle OS console.
- e0fc139: `workspaces.eraseCorrupt(name)` no longer deletes a new, healthy volume of the same name when the site's data is cleared, and another tab makes that volume, while it is still erasing the damaged one. It now fails with `OWNER_LOST`, which means that the page needs a reload.
- e9f2a2d: When a program execs while `runtime.processes()` is first called, the exec now waits for the old program's Worker to leave before it starts the new one. The new program used to be killed when that Worker held the slot it needed. A kill or `runtime.dispose()` ends the wait. If the browser cannot stop the old Worker, the exec fails with that error and starts nothing.
- 0d81897: A disk that fails to read for a moment no longer makes a healthy volume look damaged in Firefox, where a failed read throws no error. The read now fails with `EIO` instead of `CORRUPT_DISK`, so `workspaces.eraseCorrupt(name)` keeps the volume instead of deleting it. A small file, and files stored next to it, no longer stay unreadable after one failed read until the volume is opened again.
- 80f0a44: Programs that work on many files send the filesystem kernel fewer requests. A program that inherited its root directory asked for two file stats on every path, to learn whether it still had the root, and creating a file asked for the kind of file it had just created. The first answer is now kept, and the second comes with the open. Copying a tree of 200 files with `cp -r` takes 2,833 requests instead of 3,715.
- e9f2a2d: Start a threaded program in Firefox after idle thread Workers give their memory back. Firefox can report a failed allocation as a plain string, and the launch used to fail instead of trying again.
- 1cdae77: A command that is stopped with `kill()`, `signal(9)` or `deadlineMs` no longer loses its media, audio and graphics sessions or its stdin before the kill. A program that noticed the loss could exit by itself first, and the result then said `exited` instead of `signaled`. A terminal command that is stopped while it is still starting no longer gets its buffered stdin. A command that ends before it reads its stdin stream now cancels that stream, and the stream stays locked.
- e9f2a2d: Let a program finish when a signal kills it during an exec, after its old image has stopped and before the new one starts. Its `result` never settled, and `runtime.dispose()` rejected with `Process native consumers remain pending`.
- 93b3660: On Linux, the browser test runner no longer fails a teardown because the kernel needs more than five seconds to finish ending a browser process it has already killed. A process that is already exiting gets up to 40 seconds, or until the caller's own cleanup deadline if that comes first. One that keeps running, or whose state cannot be read, still fails after five seconds.
- e9f2a2d: Let a kill end a program that waits for another Worker's slot or memory while it wakes or starts. If that Worker never left, the program's `result` never settled.
- c7ff7a2: A script of the runtime that fails to download once no longer breaks the page until it is reloaded. A `fork` whose page code did not load now fails with `EIO` instead of waiting forever, `onError` receives the import error, and the next `fork` loads the file again. The display, the network, FIFOs, threads and the other parts that load on first use also load again after a failure. The code that saves and releases persistent storage when the page is hidden is now part of the runtime instead of a separate download, so storage can no longer open without it.
- e9f2a2d: Programs no longer hang when the Worker that passes notifications to them exits without an error. An exec, or a program falling asleep, waited for that Worker's answer for good when another program used it too, and the other programs hung as well. The other programs now end with status 1, as they already did when that Worker reported an error.
- 2cc2606: Fix four faults in network connections:

  - A TCP `MSG_WAITALL` receive larger than 64 KiB that a reset cuts short still returns the bytes it has, and `ECONNRESET` now stays for the next call or `SO_ERROR` instead of getting lost.
  - Cancelling a `fetch` while its response waits for room no longer sends the program a leftover part of the response.
  - A preview request that reads what the server sent during the connect now gives that room back, so the server can fill the whole 1 MiB window again.
  - A page may transfer the bytes it is given, for example to a Worker. The server used to stall after 1 MiB, and a program's write to such a page could report 0 bytes.

- c5d9eab: Check two more inputs from programs, and finish closing network sockets when a callback throws.

  - **Input from programs.** A program can no longer free the window of a `fetch` body by acknowledging more bytes than it was sent, or hand the page's preview connection something that isn't bytes. Bytes made in another realm are now accepted. The window is a threshold: a body can run past it by up to one record.
  - **Closing.** Closing or disposing a socket from inside a listener's accept no longer leaves the connection half open. One callback that throws no longer stops the rest of a close: a listener still reports that it stopped, and its path is still unbound. Closing a socket that was never given all of its bytes resets the peer. Closing a Unix listener no longer ends the connections of a listener that takes its id meanwhile.
  - **Connecting.** A connect that fails because the listener threw leaves nothing behind on its socket. An error thrown by a listener's own observer is reported to the page from a microtask, and the connection it was told about stays open. Until a listener has taken a socket's connection, connecting that socket again gets `EALREADY`, and binding it or making it listen gets `EINVAL`.
  - **Reading.** A reader gets every byte that was accepted before it hears of the end, the close or a reset, also when its own callback writes, closes or throws. A shutdown before a reset is still delivered as an end.
  - **Datagrams.** Sending a datagram whose buffer was transferred away throws a `TypeError`. It used to arrive empty.

- ff74553: Disposal saves and closes every volume at once instead of one after another, including one unmounted with `{ detach: true }` that something still holds open. A stuck or very slow disk no longer keeps a file that was just written to another volume from being saved. When several volumes fail to save, `dispose()` names those still mounted in mount order, after any that were detached earlier.
- d49b022: `stageProgram` takes an `optimizationLevel`. `ProgramOptimizationLevel.Speed` runs `wasm-opt` with `-O3` for that program, and the receipt records it. Without the option every program is still built with `-Oz`.
- 9b5ab45: `tcdrain()` and `tcsetattr()` with `TCSADRAIN` or `TCSAFLUSH` no longer wait on a pseudo-terminal until the other end has read all output, as on Linux. A shell such as Bash could not exit while nobody read its terminal. As on Linux, `tcsetattr()` with either flag still waits for another write to the same terminal that is blocked.
- 924f462: Correct the README's quick start. It installed `@waffle-os/base`, whose version on npm doesn't run on this runtime. It now loads `grep` from a published program release.
- 5da61f1: A wrong `wafflify.wasm` that runs out of stack as it starts is now reported to `onError` and downloaded again. In Chromium and Safari it stayed in use, and every `fork` failed with `ENOMEM`.
- 2db39ca: A volume that lost its storage to another tab frees its memory at once. Its cleanup timers kept its cached files and tree pages in memory until they fired.
- b5e324b: Repeating a `replaceFile` on disk storage with the same `operation` returns the first answer even when that change is not saved yet. It failed with `EINVAL` until the volume was saved. Asking again with `durability: "durable"` resolves once the first change is saved.

  Reusing an `operation` with other arguments, content or a different destination is still refused. That now includes a sealed file stage in place of an unsealed one, or the reverse. A volume saved by an older version does not record whether the file was sealed, so repeating a sealed `replaceFile` from before the update fails with `EINVAL` and changes nothing. An `ifSize` above 2^64 - 1 fails with `EINVAL`.

- 5716739: Write far less to OPFS while a program stored there is running. A pinned file, such as a running program's own executable, no longer stops the filesystem from changing its other unsaved tree pages in place. Deleting, copying and reading back 200 small files writes about 4 MB instead of 33 MB.
- ecdb216: A program that is falling asleep no longer hangs when the browser refuses to stop one of its Workers. If the Worker that passes its notifications does not stop, the program sleeps and wakes as usual. If its own Worker does not stop, the command fails, as it does for an awake program. A program that wakes on a page with no free Worker slot now asks idle Workers to leave at once, and no longer waits until they expire.
- 6d7e6bb: The `wafflify.wasm` that pages download on the first fork of a prepared program is about 20% smaller. It builds the same code for forks, byte for byte. A damaged program is still refused, but the message can differ.
- e9f2a2d: Start a threaded, graphics or audio program while other commands keep starting. Each new command could refill the spare Worker that the program was waiting to replace, until its launch gave up with `Waiting for spare Worker slot`.
- 5da61f1: A `wafflify.wasm` download that takes longer than 45 seconds, for example because the server stops sending, now fails. `onError` receives a `RuntimeFileError` with the reason `unreachable`, every `fork` that waited fails with `EIO`, and the next `fork` downloads the file again. Before, `fork` failed with `EAGAIN` after a minute and the page heard nothing.
- b936264: Fetch the Wayland SDK's `wayland`, `wayland-protocols` and `weston` sources from the `wayland-mirror` repositories on GitHub. The pinned commits and digests are unchanged. GitLab did not always serve the pinned bytes, so a build without cached archives could fail.
- a02688d: Let WebKit free a page after a reload. A page that was running a command with a graphics session stayed in memory, about 45 MB for each reload of the Waffle OS console.

## 0.0.211

### Patch Changes

- 1a60799: A program blocked in an audio wait when the mixer fails now gets `EIO`. It could get `EPIPE`, as if the stream had been closed. Audio reads and writes no longer mistake the failure for a closed stream either, though one already under way can still return its usual result, such as `EAGAIN`. A wait on a stream that another thread closes never returns the state of a new stream that took its slot. A blocked wait also returns as soon as the stream changes. It could miss a change that arrived just before it slept and return up to 10 ms late.
- 2dedb74: Garbage collection on an OPFS volume reads the previous tree in batches of up to 32 blocks instead of one block per Worker message. After a large write, the first command waits less for the collection, most of all in Safari and Firefox. A collection checks the same blocks as before and holds at most 256 KiB of blocks it has not checked yet.
- a99399c: Pages download a smaller `wafflify.wasm` on the first fork of a prepared program. It now holds only the code that builds the rewind companion. `loadWafflifyPreparation()` loads the new `wafflify-prepare.wasm`, which pages never request.
- b74ee08: Programs start from a smaller Worker file in apps built with `waffle()`. The GPU, audio and media code moved to three files of its own, and only a program that uses a device downloads that device's file. Deploy the new `gpu-guest`, `audio-guest` and `media-guest` files with the rest of the build. Other bundlers and inlined Workers are unchanged.

  `fork` now fails at once with `EAGAIN` when the child cannot load its code. It used to wait for the restore deadline.

- dd6d9db: Confirm every exit without waiting while the process owner still compares its clock with the filesystem kernel's, and keep the CPU time of a process killed meanwhile. The last stretch a killed process ran is charged at least as much as `/proc` showed for it while it was open. A `/proc` read that races the stop of a thread can still briefly show less than the read before it.
- 563f574: Keep a long-running program alive however many commands it starts. After about 4,095 filesystem lanes, which commands and threads both use, the end of a command could cut a running program off from its filesystem. A program that called `popen` without a `/bin/sh` ended with exit code 1 after about 4,090 calls. `VfsIdentity` no longer has `ownerStates`: each identity's own revocation word says whether it is revoked. A command that fails to start also no longer leaves its thread park record in the page.
- b3a126f: A page now hears why the first `fork` could not download `wafflify.wasm`. The new `createRuntime({ onError })` option receives a `RuntimeFileError` with the file's `url`, HTTP `status`, original error and a `reason`, so the page can offer a reload for an outdated file and a retry for a dropped connection. The runtime sends the request once more after a network error or a 5xx response, and after any failure it asks the server instead of the HTTP cache. A file that is not the expected module is also reported, and the next `fork` downloads it again. If the file still does not load, `fork` fails with `EIO` instead of `EAGAIN`.
- e685608: The first start of a program no longer waits for the browser's Cache Storage. Waffle keeps programs it had to prepare in the page there, and a start waited for the answer however long it took. On a slow disk that could take half a minute in Firefox. A start now waits about 20 ms per MiB of program at most and then prepares the program itself. Programs under 4 MiB no longer use the cache at all, because it saves them 20 ms or so at best and costs more than that in Firefox.
- d7f893d: A tab no longer stays on `wait: "leader"` after another tab has become ready to lead the workspace. A joining page dropped what a leader said while it still looked up the lock for that leader's earlier message, so it could miss that the leader was ready, or follow a tab that had closed. It now acts on the last leader it heard.
- b2a4408: Freeze more of the runtime's constant tables, so apps bundle their values and drop the tables.
- 2a38406: Let an idle single-threaded program give up its Worker and memory while it waits for terminal input, then continue the same read or poll when input, a signal or its deadline arrives. Programs opt in through their libc, and none of the published ones do yet. A booted system now allows 256 terminals, or 128 on devices with a small memory budget, instead of 64.
- 43392aa: `wasiBuildConfiguration` takes `idleSleep: true` to link `waffle-idle-sleep.o`, which lets a shell give up its Worker and memory while it waits for terminal input. The program must call `fork`, and the build needs the continuation fork profile and an unthreaded target.
- 91e7810: A site whose first start was cut short opens again. When storage was full or the tab died while a named root was first set up, a partly written superblock made every later start fail with `CORRUPT_DISK` until `workspaces.eraseCorrupt()` or a clear of the site's data. The next start now formats such a volume again. A volume that ever finished its format is still never formatted again, and one whose superblocks were both zeroed now fails with `CORRUPT_DISK` instead of being replaced with an empty one.
- 086019c: Load a file from `registerLazyPaths` when `exec`, a spawn, `path_access`, `path_statfs` or a path-only open reaches it through a link. The loader was asked only for the name of the link, so a program behind a link such as `/usr/bin/node -> /opt/node/bin/node` was reported missing, though `path_open` and `path_filestat_get` loaded it. A lookup now stops at the first load that fails, so a failed download is not tried again by each name the path goes by. `ENOENT` from the loader means it has nothing for that name, and no longer hides a failure for a later one.
- af990ba: Follow links that are longer than 4,096 bytes together, as Linux does. `path_open`, `path_filestat_get` and the other calls that follow a final link returned `ENAMETOOLONG` for them, though a path probe found the file. The limits stay 4,096 bytes for one path or link and 40 links for one lookup. Lookups through links are also faster: a chain costs three requests to the filesystem Worker however many links it has. Looking it up again costs none if nothing changed, except on mounts whose answers are never cached and for places too deep for one path. A file from `registerLazyPaths` is now asked for by every name its path goes by through links, and a path probe fetches it as open and stat do.
- 5339e67: Keep `CLOCK_MONOTONIC` in step across processes, timers and `/proc` when the browser gives a Worker a time origin that disagrees with the others. A Worker paused at the wrong moment could run a millisecond or more behind for its whole life, and changing the computer's clock moved every process started afterwards. Each process now checks its clock against the filesystem kernel before any of its code runs, and timers wait until the process owner has done the same. CPU time of the first processes also counts correctly when the owner's clock was off.
- 477a636: Programs with long output no longer stop forever in a write. Captured output goes to the page through a shared buffer. When a program filled that buffer with one write of 64 KiB or more, the page could miss the signal that it had data to read, and then neither side woke the other. The same could happen when several threads or processes of one command wrote output at the same moment.
- 930ff86: Limit the work of one `runtime_fs.path_probe` call. A list that expands to more than 131,072 names now returns `ELOOP`, where it could occupy the filesystem Worker for seconds. Links count, and so do names looked up again after a lazy path was fetched. Ordinary lists never reach the limit.
- 898fe29: Keep path lookups linear in the length of the path. A probe for a missing path now walks it once instead of once per component, and a recursive `mkdir` finds `/etc` once instead of once per new directory. Before, one crafted path could occupy the filesystem Worker for seconds.
- ebd7cc2: After the site's data is cleared in Chromium, a tab from before the clear no longer starts the workspace beside a new tab. Such a tab could still be waiting for the storage when the clear replaced the site's locks. Once the old leading tab closed, it took the old lock and opened the new files. Both tabs said that they led, and the new one could fail with `STORAGE_HANDOFF_TIMEOUT` after 20 seconds. The waiting tab now ends with `OWNER_LOST` and asks for a reload, also if the clear comes just before it opens its files. The same holds for a runtime without presence, whether it opens a disk at its start or mounts one later.
- 235d0ce: A browser test page sends each report at least once, even when a slow machine uses up the report's delivery time before the first send. It used to fail with "Report acknowledgement lost" without having sent anything.
- 2e4b4ce: Make file calls faster in WebKit. The filesystem kernel started and cancelled two timers for every call, only to recover from a wake that WebKit can lose. One timer now covers all programs, looks at each of them four times a second, and stops when the last one leaves.
- fc17211: A program that sleeps while it waits for terminal input keeps the CPU time its thread had used, and exits with status 1 when the filesystem kernel is lost, as an awake program does. Before, its thread clock started again from zero after a wake, and after a kernel loss it never ended. A wake also clears only the memory where starting the program may have left data.
- 5bf8fab: Disposal no longer treats a slow disk as a lost filesystem kernel. While the kernel saves its volumes, each finished storage call the page sees restarts `filesystem.shutdownTimeoutMs`, whether it succeeded or failed. A kernel the page sees nothing from for that long is still stopped and reported. A single storage call longer than the limit can cause that too. Once disposal begins, a volume whose background save failed retries it once more, and the filesystems of runtime views are revoked at once.
- f47afe2: Ship TypeScript that bundles smaller. Constants from frozen tables are written as their values, and unused tables can be dropped. Names and line numbers are the same as in the repository.
- c92414a: The loopback network is now plain TypeScript instead of a translated Rust module, so pages download less and hold no fixed buffers for it. When the page runs out of memory, one stream write returns what it had accepted or fails with `ENOBUFS`, and one datagram is dropped; other connections carry on. The `@waffle-os/runtime/network` entry point is gone. `@waffle-os/runtime/adapter/net` now exports `NetResolve`, `NetDatagramAssociation`, `NetDatagramEgress` and `NetDatagramTarget`. There, `NetNamespace` no longer has `failed()` and `watchRetire()`, and `NetNamespace.create` and `createRuntimeNetwork` no longer take a `resizable` option. Remove these from your code.
- 64c8311: Files on an OPFS volume no longer become unreadable after a large file write runs out of storage. This could happen when three things came together: the site had almost no storage left, other files had just been written and were not saved yet, and something read from the volume while `writeFile`, `replaceFile` or `replaceContent` wrote a file of 256 KiB or more. `write()` on a stage from `stageFile()` is also affected, with chunks of any size, once the stage has received 256 KiB. The large write failed with "storage is full" or another write error, as it should, and later saves reported success. After that, new files and files saved earlier could fail to read with an I/O error (`B+tree page CRC mismatch`), also after the page was reloaded. In some cases the whole volume no longer opened. A large write that fails now leaves everything else as it was. Volumes that were already damaged are not repaired. Version 0.0.210 has this bug.
- 2a38406: Recover when a program's Worker cannot load its code. The start still fails, but the page now learns that the Worker ended, so later starts work and `dispose()` completes.

## 0.0.210

### Patch Changes

- f7fa500: Pass audio and media sessions to `runtime.spawn` and `startCommand` to let WebAssembly commands use Web Audio and WebCodecs. Descendants inherit the selection. Each program that imports a selected service gets its own grant, shared by its threads.
- 5596900: Evict cached file blocks 64 at a time. Installing programs and writing many files no longer searches the block cache for its oldest entry on every block.
- 5596900: Keep recently used filesystem tree nodes cached without reordering the cache on every lookup.
- bc43354: Keep guest-only process and filesystem code out of the page, so it loads about 44 KB less compressed JavaScript at startup and 76 KB less by the time its first program starts.
- 5596900: Write the version strings in every `stat` reply straight into the reply buffer instead of encoding each one into a temporary array first.
- 3a2a6ca: Fork faster. A fork reads the parent's memory in unrolled 32-bit words to find the pages in use, and the child clears only the memory its data segments cover instead of everything below its initial size. A module whose data placement is not known in advance still has its whole initial memory cleared.
- 795c406: Mount and collect garbage on a badly fragmented workspace much faster. Adding a run of free blocks now finds its place by halving, where it used to scan every free run from the start. A workspace whose saved list of free blocks is damaged now fails to mount as corrupt, instead of failing later or reusing the wrong blocks.
- 5d59cbc: Make the lazily loaded GPU worker about 1.6 KB smaller after compression.
- 04e0d02: Keep functions of more than 10,000 IR nodes out of their only caller when optimizing a program. Large programs without fork, such as Blender, no longer fail staging because merged bodies outgrow Safari's optimizing tier.
- ff2aa51: Shrink the bundled timezone data by about half. Guests still read the exact original TZif files.
- 7d44f72: Remove the internal disk compaction pass, which nothing called. Garbage collection is unchanged.
- 3d79cfd: Stop creating `/usr/share/zoneinfo` on the root volume. Time zone data is now served at that path when the volume has nothing there, so an embedder keeps full control of `/usr`.

## 0.0.209

### Patch Changes

- 0947062: Parallelize cold process activation imports and start the process-owner Worker before root adoption with owner-first cold main-Worker overlap.
- 137e5f0: Add lazy `runtime.audio()` and `runtime.media()` facades on `Runtime`, `workers.media` and `workers.audioWorklet` options on `RuntimeOptions`, browser-only `./workers/media` and `./workers/audio-worklet` package exports, and Vite audio-worklet bundling in `waffle()`.
- 4722538: Prewarm one expiring clean built-in preview1 main Worker spare after a private main process launches, and evict it ahead of competing Worker demand, `runtime.processes()`, `runtime.display()`, or OPFS I/O slot pressure.
- 9a6688e: Fix a Chromium hang when site data is cleared while a workspace writes a new extent.
- a7ffc90: Add single-savepoint `< 256 KiB` direct DiskFS complete-file publication, `Uint8Array` overloads on `RootedFilesystem.replaceFile` and `replaceContent` (with `CompletePublishOptions`, synchronous option/buffer snapshotting, and zero-copy transferable worker transport), and bounded `RootedFilesystem.statMany` (`MAX_BATCH_STAT_PATHS = 256`) with shared wire-error revival.
- 019f24b: Add the kernel-owned `core/tz/` timezone data archive split into a synchronous startup ID index with ECMA-402 ambient `Intl` resolution and O(1) directory listing plus a lazy-loaded standard-IANA (`main`, negative-DST-preserving) slim TZif v2/v3 blob payload.
- 0b38f38: Move per-process startup diagnostic storage out of each process directory row into a shared 16-slot tagged tail pool, shrinking default 1,024-capacity process directories from 9.18 MiB to 1.30 MiB while adding dead-producer pending diagnostic settlement and pre-reuse slot reclamation.
- f88670c: Wire visible DiskFS staged publications into write-pressure scheduling and barrier overlap below 8 MiB, validate visible savepoint acceptance synchronously before commit, reclaim discarded stage data and metadata pages in memory without cleanup saves, and release aborted stage handles deterministically on cleanup failure.
- 16af4cb: Scale `TtyTable`, `TtyController`, `devfs`, `/proc/<pid>/fd/*`, `LaneSupervisor`, and `VfsEventNotify` past 64 PTYs and 94 VFS lanes using self-describing fixed-length `SharedArrayBuffer` tables (rejecting growable buffers), on-demand controller arrays, lazy `ByteRing` backing, and kernel-init lane-limit derivation from `eventNotify`.
- e2a71b7: Record continuation transport `prepare`, `restore`, and `begin` state only after the FIFO send succeeds so a throwing `PREPARE` send cannot leak `entry.parent` or leave an unhandled `prepared` rejection during rollback.
- a84abf9: Avoid recomputing the default production Knip configuration twice on CLI startup.
- b85e4b9: Batch burst host filesystem watch notifications in `HostWatches` with leading-edge microtask delivery, an 8 ms / 256-event / 64 KiB burst window, synchronous flushes on `sync`, `drain`, and storage park barriers, and immediate timer cancellation on explicit close and disposal.
- fdbe1d1: Reuse the calling Worker in place on eligible single-threaded private-memory `execve`, reserving successor page budget and attach headroom before commit and deferring prior-generation refunds until physical Worker exit proof.
- 2a647da: Grow the translated runtime network buffer in place via lazy-promoted resizable `ArrayBuffer` on unbounded runtimes while keeping exact-length copy growth on bounded runtimes.
- 4dc5169: Skip the redundant zero-block extent flush during OPFS fresh volume format (preserving the open-intent identity barrier) and issue a contained read-only OPFS root hint after attaching I/O worker ports.
- b557803: Speed up the WebAssembly bytecode scanner in `memory/code.ts` and `interrupt/threaded-initializer.ts` with a 256-entry opcode table, inline bitwise LEB128 decoding, and zero-allocation function body scanning while preserving all validation and policy rejections.
- 89e1884: Optimize DiskFS CRC-32 with lazy slice-by-8 aligned word lookups, speed up `Sha256Hasher` with inline signed 32-bit operations and reusable padding/snapshot buffers, and use direct little-endian reads/writes in CoW B+tree 4 KiB page encoding and decoding.
- a39c6c5: Raise the default `wasm-opt` timeout in `@waffle-os/runtime/tooling` to 30 minutes (`DEFAULT_OPTIMIZER_TIMEOUT_MS`) and add optional bounded `timeoutMs` / `optimizerTimeoutMs` overrides (up to `MAX_OPTIMIZER_TIMEOUT_MS`) for large Wasm modules.
- 1f4639e: Unify per-image shared control buffer settlement across main, restore, in-place, and secondary Worker launches (including `TerminalOutputReader`, `TerminalOutputBudget.order`, secondary `claim`, and per-image `EXEC_COMPLETION_BYTES` buffers reused across `exec` and child-mode `forkExec`), and track physical-Worker Part B pipe buffer accounting per stable allocation identity across pipe reuse and root retirement.
- 3b6567f: Add bounded, zeroed-before-reuse `SharedArrayBuffer` slab pools backed by `BufferCharge.idle()` / `reclaim()` ledger eviction for proven-unmapped filesystem lanes and slot tables (separating recycled slot-table charges from fresh cell charges), guest-only process owner request areas (capped at 32 KiB grown body, strictly excluding command areas), and page-retired terminal output rings, each capped at 8 entries with a 30 s idle expiry timer and immediate flush on runtime disposal.
- e096b73: Optimize SHM software display BGRA-to-RGBA swizzle with split opaque and premultiplied `Uint32Array` word loops, an exact 256-entry reciprocal unpremultiply LUT, and unaligned byte fallbacks.
- 4197de3: Pack private continuation `fork()` memory snapshots into 4 KiB sparse non-zero pages (falling back to a full dense buffer above 75% occupancy) and overlap private child restore preparation with parent unwind and capture.
- f80810f: Raise the default interrupt module cache capacity to 64 entries (with a 128 MiB cap on bounded shared-memory platforms), statically bundle fork capture with lazy continuation loading, overlap worker bootstrap module imports, and memoize leased program compilation helper loads.
- 2d7db1a: Add optional `webgpu?: boolean` (default `true`) to `RuntimeSupportOptions` so callers of `probeRuntimeSupport({ webgpu: false })` can skip WebGPU adapter and device creation while keeping the live module-Worker and `SharedArrayBuffer` check intact.
- f85f121: Mount read-only `/usr/share/zoneinfo` (`ZoneinfoDriver`), add the unified filesystem-owned virtual `/etc/localtime` fallback symlink across VFS call paths, and add `RuntimeOptions.timezone` for per-runtime timezone configuration.
- 94b5387: Wafflify now builds lazy rewind bodies in a companion module when a program forks. It also drops redundant branch hints from rewind bodies and simplifies uniform branches. Rebuild prepared programs with Wafflify revision 7 for continuation ABI 2 and `waffleHostInterface` 10.

## 0.0.208

### Patch Changes

- 7957cdd: Fix a WebKit shutdown race that could leave the last frame visible after disposing a display.
- e105315: On persistent workspaces, programs can now finish small reads while Diskfs writes an unrelated file, as long as the write leaves the blocks safe to read.
- a82c9eb: Diskfs lets writes that fit in memory proceed while it saves a published file, symlink or tree. Watchers see the change as soon as readers can see it. The durable call still waits for storage to confirm the commit.
- 9547a57: Track background sync scheduling per Diskfs driver in the kernel Worker and trigger background saves or predecessor waits from accepted buffered writes once unfrozen resident blocks cross 4 MiB or 8 MiB.
- 2ccdd8f: Add `DisplaySurface.rebindSink(canvas)` for zero-copy cross-document display canvas rebinding with per-document observers and shutdown clear-check compatibility.
- 1150064: Add `display.createShmOutput()` to stage opaque software image groups and publish committed frames to a document-local canvas.
- 94209cd: Skip starting new Diskfs commits for best-effort kernel background syncs when a volume's storage gate is holding, preventing queued background wakes behind a park from wedging the commit and mutation chains while preserving explicit sync semantics and post-reattach flushing.
- 4797f48: Keep `/proc/<pid>/stat` and `/proc/stat` CPU accounting monotonic across `SIGKILL`, lane detach, and process exit settlement by moving per-image live CPU slots into `ProcessDirectory` with owner-only per-row seqlock folding.
- a406a3c: Deliver an uncaught guest error once to the process's terminal or redirected stderr. If another thread replaces stderr during delivery, stop before writing to the new destination.
- f7c8508: Nonblocking reads from inherited pipes and reopened FIFOs now return queued bytes immediately. Once the last writer closes, readers drain those bytes before seeing EOF.

  The pipe layout changes from 9 to 10. Use the same runtime build in the host and every bundled Worker. Embedders can remove the pipe relay options and calls to `pumpRelay()` or `startRelay()`. The broker still watches for closure and recovers stopped Workers.

- 848f62b: A program that runs out of stack now ends by `SIGSEGV` (status 139), as it does on Linux. Before, it exited with status 1 and printed the browser's own `RangeError`, and a stack that ran out inside a system call could come back to the program as `EIO` or `ENOMEM`.
- 742a43b: Copy full descriptor tables across multipart VFS staging snapshots during threaded `fork()`, loading fork request and snapshot codecs on demand.
- 05ec4a8: The runtime now rejects inconsistent filesystem replies when starting a child process. If cleanup also fails, the caller receives the original spawn error and the runtime reports the cleanup failure separately.
- 7ea27c9: Waffle checks OPFS storage again after a file lookup completes. If site data was cleared during the lookup, the worker can report the loss before trying to open the old file, which could leave storage unusable across tabs in Chromium.
- 02a7475: Bound the filesystem Worker's background sync debounce to five seconds from the first unsaved change so continuous writes cannot starve automatic saves.

## 0.0.207

### Patch Changes

- 7a7091d: When browser processes outlive the five-second SIGKILL confirmation window, the test runner now includes their process state and kernel wait channel when available.
- 94801a5: `close` and `dup2` return once the pipe, FIFO or terminal end they closed is released, so every thread sees it closed at once. A nonblocking `read`, `write`, `poll` or `epoll_wait` right after a close could miss the end of file, the `EPIPE` or the hangup when another thread had made the pipe or terminal, and `epoll_wait` could miss it on any FIFO. A close still returns at once while another thread is reading or writing that end.
- 16ba84f: `exec` and `fork` no longer fail with `EBADF` when another thread closes or replaces a descriptor at the same time. The new program gets the files that were open when the kernel copied the table, each with its own close-on-exec flag. They also no longer fail on a pipe whose memory is gone, and a pipe that the kernel cannot map for lack of memory now fails the call instead of going missing.
- 0c48f78: In Safari and Bun, a memory group member now stops waiting if its wait closes while the Worker is collecting garbage between futex wait steps.
- 8160a46: On persistent workspaces, `statfs`, `fstatfs`, `statvfs` and `fstatvfs` now report the Diskfs volume's block budget, free space and mount flags. Programs can check whether a mount is read-only. The counts include pending writes and cannot predict how much storage the browser will grant.
- 479b4a1: `exec` now gets the new program's memory while the old program can still carry on. When the browser has no memory left, `exec` returns `ENOMEM` and the caller keeps running. Before, the process could end with status 126.
- 3cd7a46: A volume whose disk broke takes unsaved writes back as soon as any call finds it, also a read or the first call after the disk broke. Until now only a write that failed on the disk did that, and otherwise files showed changes that could never be saved.
- 2741800: Rebuild Preview 1 guests with Waffle libc 0.4.33 to read load averages with `getloadavg` and list the guest's IPv4 and IPv6 loopback addresses with `getifaddrs`. Link `waffle-process.o` for load averages and `waffle-sockets.o` for addresses. The caller's nice value is zero. `setpriority` rejects attempts to change it.
- a3f7d94: The kernel now checks for pending signal handlers as system calls such as `stat` and `open` return, on both the main thread and workers. This lets a shell notice Ctrl-C while looking up a command. Completed calls keep their results. Signals arriving after the check may wait for the next delivery point.

  Rebuild guests that install handlers with Waffle libc 0.4.32. It retries deferred delivery after the outermost unlock so a handler can call `close` without waiting on its own thread's lock.

- 48c7988: The last output of a booted system no longer gets lost. When PID 1 exits or crashes, or the system is rebooted or stopped, everything the programs wrote to the console and to terminals from `openTerminal()` reaches the host, followed by the end of the stream, also when the host starts to read later. Before, the stop dropped up to 64 KiB of unread output. The stop still never waits for the host to read.
- 36b842c: A volume on a full site mounts again after a tab crashed, or was closed, while a program still had a deleted file open. Opening it has to save that the file is gone, and failed with `ENOSPC` when not a single block was free, so nothing on the volume could be deleted either.
- 6dbaf6a: Waffle now checks whether a failed OPFS root listing used the current storage bucket. A stale or unverified root gives an I/O error, so you can retry the open with fresh handles. Never clear site data automatically in response to `STORAGE_RESTART_REQUIRED`. Another tab may already have saved new files.
- a5e74a8: If an OPFS worker fails to start and refuses to stop, Waffle retries shutdown before allowing another runtime on the page. A failed catalog worker also keeps its lock and handle permit until shutdown succeeds.
- 9d6df93: Create files with their final metadata before downloading their bytes. Guest lookups return immediately. Opens and executable launches share one download per inode. Use `createPending`, `servePending` and `fillPending` for known files. `registerLazyPaths` now accepts only directory prefixes.

  Diskfs can open existing volumes. Once this version commits a change, older runtimes refuse to open the volume.

- 190336d: When a thread unblocks several pending fatal signals at once, Waffle now reports the same terminating signal as Linux. For example, SIGSEGV takes priority over SIGHUP.
- f54368e: `ioctl(fd, FIONREAD)` on the write end of a pipe or FIFO now gives the bytes nobody has read yet, as on Linux. It always gave 0 before.
- 5ce3480: A caught signal that the main thread raises just before another thread calls `exec` no longer reaches the new program. The new program has no handler for it, so the signal could kill it. The main thread of a program that has started a thread now sends its own `raise` and `SIGPIPE` signals through the process owner, which adds about 0.2 ms to such a `raise`. A `SIGPIPE` sent this way reports `SI_USER` and the process ID, as on Linux. In a program without threads, only a `SIGPIPE` that it blocks changes, in the sender it reports.
- ec32319: Repeated writes to a full 2 GiB volume no longer scan the whole volume on every refusal. Waffle keeps up to 1 MiB available for deletes and small updates, and checks for space again when files shrink or snapshots release their blocks.
- 011e4d8: When the process owner refuses a launch during registration, it now releases the terminal references transferred for that launch. Previously, a closed terminal could keep a PTY slot occupied and cause later opens to fail with `ENOSPC`.
- e23641b: Release the kernel Worker's reference to a file stage after replacing a file or its contents. A failed publication leaves the stage available to retry.
- 55d0a37: `runtimeAvailability()` reports whether this page can start a runtime after a failed startup or disposal. Workspace presence now waits for the previous runtime to release the page before calling `start` again. Hiding the page, following another leader or leaving cancels that wait.
- fe00161: A program that waits for a pipe or FIFO with `EPOLLET` and stops reading at a short read no longer hangs with bytes left in the pipe. `epoll(7)` allows this, and tokio reads that way. On Linux a short read means the pipe is empty, but here a read could also return less than the pipe held: after a second process had the read end, after a FIFO's read end was opened again, while another thread read the same end, or when it asked for more than 64 KiB. Such a read now gives the watch another event.

  A watch also no longer misses an event when almost exactly 4 GiB went through a pipe since its last one.

  The pipe layout version goes from 8 to 9, so the host and every prebundled worker must use the same `@waffle-os/runtime` version.

- 36b842c: Deleting saved files on a full site frees their space, also while other writes wait to be saved, and also after the volume was closed or a tab crashed in between. Each OPFS volume holds back up to 16 MiB of the site's quota for the commits that free space, so new writes reach the limit that much earlier.
- ca0233c: After a failed workspace open, Waffle checks that its storage root is still current before cleaning up. In Chromium, even looking up a directory through an old root after a site data clear can delete files another tab has just saved.
- 2162d57: Keep fatal signals pending while a process is stopped. SIGCONT lets them take effect in Linux signal order, and SIGKILL still ends the process immediately. After a terminal hangup, the session leader's exit now resumes the former foreground group.
- 043857a: A program that polls a terminal immediately after a blocked read, write or settings change now sees the updated readiness. Previously the call could return before the terminal published its changes.
- f1bc216: After `tcsetattr`, an `EPOLLET` watch on a terminal slave now reports readable input and writable output again, even when the settings stay the same. As on Linux, `TCSAFLUSH` drops pending input, so an input-only watch stays quiet.
- dedd735: Use `shared.local.reply(bytes)` for terminal emulator responses so they leave the last typist's size in effect. A blocked write no longer changes the size. Revoking a view discards any input the terminal has yet to accept. If the terminal fails, the local output reader receives the error and the mirrors end.
- 15ff8ab: A thread that returns now ends as soon as its Worker reports that nothing of it is left running. Its ids, filesystem lane and place in the process are free at that point, and only its memory charge waits for the Worker to exit. Before, all of it waited for the exit.
- 4959cb9: A process's next thread runs on the Worker its last one left, so it starts without loading a Worker. A process keeps up to one idle Worker per reported CPU, or one on a page with a memory budget, and they stop with the process, after 30 seconds without a new thread, or when another launch needs their place or memory.

## 0.0.206

### Patch Changes

- 0d72008: In Chromium, a page with a small declared memory budget can keep starting programs one after another. Such a page could fill its budget with finished programs' memory, and every later start then failed with `ENOMEM`, because Chromium had no reason to collect that memory. The runtime now makes Chromium collect before that point. This blocks the page for about 40 to 120 ms each time. Pages without a budget and other engines are not affected.
- ca6c131: A program killed by a signal, or ended by another of its threads, no longer sees an error from a call that failed because it had already ended. Such a call could return `EIO`, and a program that ignored it ran on until its next checkpoint. The call now never returns, as on Linux.
- 84c49e7: GPU surfaces support WebGPU's `mailbox` present mode, and `wgpuSurfaceGetCapabilities` lists it. A new frame replaces the one that still waits for the screen, so the last frame a program presents is always the one that stays, even if the page was hidden. `fifo` presents as before. It now also reports the validation error of a frame already on screen when the next frame failed first, which used to be lost.
- 6d307f2: A download that `exec` no longer needs now always stops. When a handler changed which program `exec` wants, just as the earlier program had been found, the download of the new one could run to its end even after the process was killed.
- 22e2832: A pipe that a thread makes just before it returns stays usable by the rest of its process, even when the page is too busy to hear of the pipe within 50 milliseconds. Before, another thread's read or write could fail with `ENOTSUP`.
- 4ac6f3c: Disposing a runtime, or ending its start, no longer crashes the page now and then in WebKit 27.2. The browser crashed when a Worker was stopped while it waited for the next `entries()` result of an OPFS directory. Waffle now lists directories with `values()`, which does not crash.
- 9ae49a6: A tab from before the site's data was cleared, which still has a file open in the old storage, no longer keeps new tabs from finding or making storage. A clear at the moment a new tab passes over such a directory no longer breaks the site's storage in Chromium.
- 75a519a: `leave()` now ends a workspace's presence for good when the app calls it from an abort listener, on the start's signal or on the lease's. The page used to go on as a follower, a parked page or a joining one, and could keep a lock request it never let go.
- b45576a: Return all waiting bytes from a read of a pipe that several processes share, when the read before it was answered just as it asked again
- d0cd02f: Let a long-running program keep opening pipes under a memory budget. Each pipe a program made counted against its 64 MiB quota for as long as it ran, so a shell stopped with "Out of memory" after 251 command substitutions or pipelines. A program now uses the buffer of a closed pipe for its next one. The pipe layout version is 8.
- d8a50b2: In Safari, a page could stand still while a program slept in a blocking call, for as long as the program slept. A sleeping program now wakes briefly from time to time, every ten seconds at most, so that garbage collection can go on.
- 54b2697: A program that waits for a terminal with `EPOLLET` no longer hangs while a blocked write has more for it. When a read made room and the waiting bytes filled it at once, the terminal held as much as before, so the watch got no event. Both sides of a terminal now give an event for every arrival, as on Linux, also for an end of file typed behind an unread line.

## 0.0.205

### Patch Changes

- e96723f: A filesystem change no longer gets slower with each folder the page watches. After every change made by path, the kernel checked that each folder opened with `filesystem.watch()` or `filesystem.root()` was still where it had been opened. It now checks only the folders whose path that change could have moved, removed or replaced. Watches and roots end in the same cases as before. Folders on a host directory mount are still all checked, because other processes can move them without the kernel hearing of it.
- e96723f: Ctrl-C now works while `exec` waits for a program that is still downloading. Before, `exec` ignored every signal the program handles until the download ended, which could take up to 50 seconds. A handler now runs at once and the wait goes on, with the same download. `exec` fails with `EINTR` only when a handler without `SA_RESTART` took `SIGINT`, `SIGTERM`, `SIGHUP` or `SIGQUIT`. `exec_access` follows the same rule, so it no longer fails because a background job ended. A process can now also be stopped and continued during the download.
- e96723f: A blocking write larger than the free space now writes every byte, as on Linux. Before, `fd_write`, `sock_send` and `runtime_net` sends on pipes, FIFOs, terminals and sockets returned as soon as some bytes fit, so a program that did not check the count lost the rest. Such a write returns a smaller count only when a signal handler ran, the thread was canceled, a timeout or an error ended it, or the last reader left, after some bytes were written. `sendmsg` with descriptors sends more than 64 KiB in one call.

  When the last reader of a pipe leaves after part of a write, the write returns the count and `SIGPIPE` is raised, as on Linux.

  When a signal handler with `SA_RESTART` replaces the descriptor of a blocked read or write, the call goes on with the new descriptor, as on Linux, also for a pipe end received over a Unix socket. That failed with `EBADF`.

- a084270: A page with a declared memory budget no longer refuses a program because finished programs' memory has not been collected yet. Chromium and Firefox can leave that memory uncollected for a long time, so a page that started many threaded programs one after another could fail with `ENOMEM` while nothing used most of its budget. When a start doesn't fit, the runtime now stops counting the memory of programs whose Workers have all provably stopped, oldest first. At most half the budget can be uncounted and still uncollected at once. `runtime.sharedMemory.snapshot()` and the refusal report it as `uncollectedBytes` and `uncollected`.
- e96723f: Fix a crash of the whole Bun process after programs made thousands of system calls. Waffle kept views that follow the length of a growable buffer, and Bun's engine can free such a buffer while it is in use. Views over shared memory now have a fixed length and are renewed when the memory grows. In Bun, Waffle also no longer makes a program's private (unshared) `WebAssembly.Memory` resizable: its `memory.buffer` is a fixed-length buffer that growth detaches, so code that keeps it, or a view over it, must read `memory.buffer` again after growth. Browsers keep the resizable buffer. The second argument of `memoryViews` in the worker adapter changed from `"allowed" | "forbidden"` to an options object: `"forbidden"` becomes `{ resizePrivateMemory: false }`. Its type, `MemoryViewOptions`, is exported too.
- e96723f: `fork` now fails with `ENOMEM` when the browser has no WebAssembly memory left for the child. It used to fail with `EAGAIN`, which tells a program to try again, so bash retried for about 15 seconds before it gave up. At the kernel's own limit on programs `fork` still fails with `EAGAIN`.
- e96723f: A program that closes its GPU connection can open the next one at once. Before, the open could fail with `EINVAL` until the page had heard back that the old connection was gone. The same applied to a program with eight connections that closed one and opened another.
- e96723f: A nonblocking read of an empty terminal with `VMIN` 0 and `VTIME` 0 returns 0, as on Linux. Before, it failed with `EAGAIN`, so a program that takes 0 for "nothing typed" saw an error.
- e96723f: The page runner no longer fails the first page with "navigation timed out" when the disk is busy. Chromium answers its first request only after it has read the new profile's cookie database, and that time counted against the page. The runner now waits for it while the browser starts.
- e96723f: The page runner no longer reports its scratch directory or its report server as `unconfirmed` when a busy machine takes more than two seconds to clean them up.
- e96723f: Report a closed pipe correctly while another process opens or closes an end. A nonblocking write to a pipe with no readers could return `EAGAIN` instead of `EPIPE` when another writer closed at the same moment, a read at end of file could return `EAGAIN` when another reader opened, and `poll` could miss the hangup. A pipe read by several processes, and a FIFO whose read end was opened again, now report `POLLHUP` together with `POLLIN` while bytes remain after the last writer closed, as a pipe with one reader already did.
- e96723f: In a program with threads, an empty terminal read with `VMIN` 0 and `VTIME` 0 no longer asks the kernel to hold the descriptor, because it never waits. A blocking terminal write longer than the room for its output no longer sends its bytes to the process owner twice.
- e96723f: A refused `filesystem.writeFile`, such as an exclusive write to a file that exists or a conditional write whose content does not match, no longer makes the next change check every folder the page watches or holds open.
- e96723f: A process that is sending a large request to the filesystem is no longer taken for one whose filesystem was revoked.
- e96723f: The runtime no longer reports a leaked pipe ring reference when a process has exited and its pipe has already closed.
- e96723f: Clearing the site's data no longer locks the site out of its storage. In Chromium, a page that was open during the clear could leave its files' paths locked until the browser restarted, so every later page failed with `STORAGE_HANDOFF_TIMEOUT`. New storage now gets its own directories, named with a random suffix, so it never uses a path from before the clear. Existing workspaces stay where they are. An open page now also checks its storage when its window gets the focus, so it reports `storage-lost` without waiting for the next save. That now works in Safari too, and in Firefox a page that was opening files no longer keeps the clear from finishing. A tab opened after the clear starts even if an old tab still led the workspace. `STORAGE_RESTART_REQUIRED` now says what helps: clear the site's data again.
- e96723f: Program downloads, command input, network requests and the relay client no longer freeze a page in Safari. They called `releaseLock()` on stream readers, and a garbage collection that starts during that call can stop the page or Worker for good ([WebKit bug 326046](https://bugs.webkit.org/show_bug.cgi?id=326046)).

  A stream you pass to Waffle now stays locked after Waffle is done with it. This affects a command's `stdin`, the streams an outbound connector returns, and the output of a terminal passed to `shareTerminal`. Give each command its own `stdin` stream: a finished one passed to a second command used to read as empty and now throws. Waffle also cancels a `stdin` stream or preview request body that gives it something other than bytes.

## 0.0.204

### Patch Changes

- 3473a96: Aborting `workspaces.import`, `export` or `remove` now rejects at once while the call waits for the workspace catalog or for OPFS handles, instead of after as long as 20 seconds. An aborted import deletes its unfinished workspace in the background.
- 97fa2fb: Programs can read the CPU time they use. `clock_time_get` and `clock_res_get` accept clocks 2 (the process) and 3 (the calling thread), which count time spent running and not time spent waiting. `waitid` takes a new `WUSAGE` option (`0x02000000`) that adds the child's CPU time to a 32-byte result, and the new import `runtime_proc.children_cpu_time` reports the time of every child the process waited for. `/proc/<pid>/stat` shows a busy loop's time while it runs, not only after its first wait.
- 7b73eeb: An `EPOLLET` watch of a pipe's read end no longer misses a write that was half done when the watch looked.
- 5ff8c3f: Fix a kill during `exec` that could break the whole runtime. If a program was killed, or the runtime was disposed, just as `exec` handed the process over to its new image, `runtime.dispose()` rejected with `Process broker cleanup failed` and the page could not create another runtime. The process now ends by the signal, and everything both images held is released. A program killed while its new image launches is also no longer reported as an error.
- defb534: Writes are no longer lost when storage is full. When the background commit failed because the site had used up its quota, the kernel dropped every write since the last commit and returned to the older content without telling anyone. A hidden page could then report itself parked, and `close()` and `dispose()` could succeed, with the old data on disk. The kernel now keeps those writes, tries the commit again until it succeeds, and fails every `sync()` with `ENOSPC` until then. Meanwhile a call that adds data fails with `ENOSPC`, and deleting, shortening and renaming still work. A hidden page keeps its storage until the writes are saved.

  `dispose()` now names every workspace it could not save, and an error with several causes carries an error code.

- a766688: `poll` on a FIFO's read end no longer reports `POLLHUP` while a writer that opened it after an earlier end of file is still open.
- 22b93ac: A FIFO reader that reached the end of the file no longer sees the end a second time before the bytes of a writer that opened, wrote and closed since.
- f19fb9e: A blocking call interrupted by several handled signals now restarts when the first handler that ran has `SA_RESTART`, as on Linux, where only the first signal taken meets the call. Before, every handler had to have it. libc's new `NO_RESTART` dispatch bit still ends the call with `EINTR` when a `pthread_cancel` request can act there, even if it arrived during a later handler.
- 35b6678: A GPU connection that a program has closed no longer counts against the eight-connection limit or the GPU service's memory budget when the next connection opens. Before, an open that reached the service right after the close could be refused with `ENOMEM`.
- cba4afa: A program that catches everything can no longer run on after it ended. The runtime ends a guest by throwing out of the import it called, and a Wasm `catch_all` (C++ `catch (...)`) could catch that. The program then went on after `proc_exit`, after a fatal signal or after another thread's `exec`, and a secondary thread that caught its own `proc_exit` left the process hanging. The import now ends in a trap, which no `catch_all` catches.
- 0082961: A thread that sleeps in `fd_read` or `fd_write` on a pipe keeps the pipe open when another thread replaces the descriptor, for example with `dup2`. The read or write could end early or fail before, and the other side of the pipe could get `EPIPE`. A read or write of a pipe that was replaced just before it started no longer fails with `EBADF`.

  An interrupted `epoll_pwait` whose epoll another thread closed now returns `EINTR`, as on Linux, not `EBADF`.

- a927686: A guest no longer misses network news that arrives while it handles earlier news. The watcher compared the network ring only with its state after the callback, so a record written in between woke nobody. Under steady traffic the ring could then fill up, and both sides waited until the guest made another network call. The network and file change watchers also give their thread a task turn when changes keep coming, so its other tasks no longer wait for the traffic to pause. `NetHost.onNews` also reports news that came before it was registered, and calling it again replaces the callback without a second wake for each record.
- 3454a8a: A nonblocking read of a pipe no longer returns `EAGAIN` while bytes are left, when another thread reads the same end. An `EPOLLET` watch reported those bytes only once, so a program that waited for the next event never read them.
- e8256c9: Read a pipe across writes until the buffer is full or the pipe is empty, as on Linux. A read used to return one write's bytes at most. A program that takes a partial read beside a hangup for the end of the pipe could lose the rest. An `EPOLLET` watch now also reports bytes the relay delivers after a read returned `EAGAIN`.
- d0f3573: Clearing the site's data in Chromium while a page leads a workspace no longer leaves two leaders, or a new page that switches between `"joining"` and `"follower"` thousands of times a second. The first start of a workspace in a browser, or after a clear, now listens for 1 second first. A page that hears a page from before the clear waits with `wait: "old-page"` until that page has closed the workspace's files and been silent for 5 seconds, so the browser no longer deletes what the new page writes. Presence ends on every page that was open during the clear with an `OWNER_LOST` error that asks for a reload, instead of joining again after `"storage-lost"`. Hiding a page after such a clear now reports `"storage-lost"` instead of hanging, and a storage check that cannot read the volume's metadata no longer ends an intact runtime. The presence protocol revision is 2.
- 9170d04: Calling `presence.leave()` inside the first `onChange` that says the page follows no longer leaves a Web Lock request queued after `leave()` settles. A workspace's first start no longer leaves a `BroadcastChannel` open when the browser is slow to say which locks are held.
- 998ddf3: A program can send the same pipe end over a Unix socket more than once. After the first message was received, read past or dropped, the next `sendmsg` with that end failed with `EBADF`.
- 9c5eca8: Declare `pthread_attr_getscope`, `pthread_attr_setscope`, `pthread_getconcurrency`, `pthread_setconcurrency`, the `PTHREAD_SCOPE_*` constants and `RLIM_SAVED_*` in the Rust `libc` crate for Waffle.
- 98c4922: Four storage failures are handled as the documentation says. Writes to a volume that was detached while a file on it is still open are saved in the background, and `sync()` covers that volume too. If its last close loses writes, a `sync()` that runs meanwhile fails, or else the next one does. A disk that breaks while a large file is staged takes unsaved writes back at once, instead of showing them until the next mount. In Firefox, creating a workspace on a full site fails with `ENOSPC` instead of `EIO`. A page that becomes visible again while its storage waits to park leaves no timer behind.
- df2cd44: Killing a program while it or one of its threads is still starting no longer logs `process controller failed`. What was starting could find its pipes, filesystem or command already gone, and the runtime reported that as an error. A thread or process that fails to start in a program that goes on is still reported.
- e9a2667: Pin `waffle-computer/wasi-libc` `waffle-v0.4.30`: `sem_open`, `sem_close` and `sem_unlink` give named semaphores between processes, a signal handler ends `sem_wait` and `sem_timedwait` with `EINTR` as on Linux, and `pipe2` takes `O_NONBLOCK`. `sysconf` reports `_SC_SEM_NSEMS_MAX` and `_SC_SEM_VALUE_MAX`, and `acosf` and `atanf` round their end points to the nearest float. A program that installs signal handlers must check the result of `sem_wait`, as on Linux.
- 9bb7bca: Pin `waffle-computer/wasi-libc` `waffle-v0.4.31`: `setvbuf` gives stderr a line or full buffer when a program asks for one without passing a buffer, as glibc does, so a shell's redraw reaches the terminal in one write instead of one per character. `siginfo_t` names the sender's uid again for `sigqueue` and `pthread_kill`; programs built with `waffle-v0.4.28` to `waffle-v0.4.30` read it as 0 until they are rebuilt.

## 0.0.203

### Patch Changes

- d9fd974: Creating or opening OPFS workspaces at the same time no longer fails with `EMFILE` ("Aggregate OPFS handle limit exceeded") while other handles are on their way back. The request waits up to 20 seconds for handles to come free, and stops waiting when its runtime stops or its open is aborted.
- b3bcb44: The page no longer keeps a reference to a finished threaded program's shared memory. Before, the browser could not collect the last finished program's memory, so it stayed charged to the page's budget.
- 19db240: Signals no longer overwrite 4 bytes of a program's stack. In 0.0.201 and 0.0.202 the kernel wrote a 28-byte signal record, but programs built with wasi-libc `waffle-v0.4.27` or older reserve 24 bytes for it, so a signal given to a handler changed whatever the interrupted code kept behind the record. In `dash` this could make a pipeline lose its output and still exit 0. The record is 24 bytes again. A queued signal's sender uid now travels inside it, so `si_uid` is 0 until libc reads it from there.
- e73c1e9: Stopping a booted system or a command no longer freezes the page while another Worker keeps changing the process directory. The page waited for the stop in a loop that went on at once whenever the directory had changed, so timers and Worker messages, including the stop report it waited for, ran only after the changes ended. Those loops now give the page a task turn on every pass.

## 0.0.202

### Patch Changes

- 3231cbb: Keep a threaded `exec` going when another thread exits. Once `exec` was accepted, a thread of the old program that called `proc_exit`, returned from `main` or trapped could still end the process with its own status, and the new program never ran. Now only that thread ends, as on Linux. A signal that terminates the process still wins.
- 1785da2: A program that calls `exec` no longer leaves its process directory, pipe registry and first filesystem lane on the page after it exits. The page kept them, about 10 MiB of shared memory per program, until the runtime was disposed. With a custom process host or Worker they also stayed charged to the page's memory budget, so later programs could be refused.
- cc6e6d1: A descriptor call no longer fails when another thread replaces the descriptor, for example with `dup2`, at the same moment. `dup`, `dup2`, `F_DUPFD`, `F_SETFD`, `F_SETFL`, `fd_renumber`, rights changes, `fd_reopen`, `runtime_proc.read` and `write`, and the eventfd, timerfd, signalfd and epoll calls could return `EBADF` or `ESTALE` then. They now act on the descriptor's new file.
- 99d7ff2: An executable file that imports `runtime_gpu` now starts without a graphics session, as a registered program does, and `runtime_gpu.open` returns `-ENODEV`. Before, its launch failed with `ENOEXEC`. An image that starts after its session was revoked gets the same result.

  The interrupt rewriter revision is now 55, so prepared programs must be prepared again.

- 257b460: A WebGPU connection can now hold 16,384 live objects instead of 4,096. Large programs such as Blender reached the old limit in ordinary use and could create nothing more. The guest WebGPU SDK has a limit of its own, so a program gets the larger one only after it is rebuilt with an SDK that raises it.
- fce7b4e: A render pipeline whose fragment state leaves a color target unused, by giving it the `Undefined` format, now reaches the browser with `null` at that location, as WebGPU's JavaScript API expects. Before, the hole became a target with no format, so `createRenderPipeline` threw and every draw with that pipeline failed with "No pipeline set". A hole that also sets a blend state is still refused, as Dawn refuses it.
- 4263e06: An error that leaves a signal handler now always leaves the system call that ran the handler. A stack overflow in a handler used to come back from the call as `ENOMEM` or `EIO`, and the program carried on. Now it ends the program with a diagnostic, as an overflow outside a handler does. Guest JavaScript can no longer change how the runtime classifies an exit, a `siglongjmp` or a failed fork by hooking `instanceof`. In Firefox, `spawn`, `exec`, `fork` and thread starts now report `ENOMEM` when an allocation fails.
- 760865f: A wait with the longest timeout no longer reports a timeout at once in Chromium. A bug in V8 ends `Atomics.wait` immediately when its timeout is exactly 2^63 nanoseconds, and the kernel passed it that value for `memory.atomic.wait32`, `memory.atomic.wait64` and the memory group futex waits. libc uses the longest timeout for any deadline more than 292 years away, so `sem_timedwait` and the other timed pthread waits could fail with `ETIMEDOUT`.
- e4172d6: Add named semaphores to the filesystem kernel: `runtime_fs.sem_attach`, `sem_detach`, `sem_wait`, `sem_post` and `sem_getvalue`. Processes that open the same tmpfs file share its count, waits follow Linux's rules for deadlines, signals and `SA_RESTART`, and `fork` keeps the open semaphores. libc's `sem_open` does not use them yet.

  The interrupt rewriter revision is now 56, so prepared programs must be prepared again.

- 09e27bc: Operation diagnostics keep a row for every live image. When all rows are in use, the table adds another 16-row shared buffer, charged to the page's memory ledger. Before, the table had a fixed 16 rows. A process with a thread per CPU (16 threads plus its main thread) could find it full and count an image in `skippedImages`. Now `skippedImages` counts an image only when the ledger refuses another buffer.
- ad2c6ca: `poll`, `select` and `epoll_wait` now return a descriptor that is already ready when a signal is pending too, as Linux does. Before, `poll`, `select` and an `epoll_wait` that may wait ran the handler and failed with `EINTR`. A zero-timeout `epoll_wait` already returned what was ready, but its handler ran only later. The handler now runs before every one of these calls returns. Programs without a signal dispatcher keep the old order.
- e3fd166: A filesystem watch that overflows again after its reader took the last overflow notice now reports the new overflow. Before, when no ordinary change arrived in between, the second notice was dropped, so the reader could treat a stale view as complete. Overflows that arrive while a notice is still unread share that one notice, as before.
- f05c8d7: A pipe is now reported writable only while a write of `PIPE_BUF` (4096) bytes goes in whole, as on Linux. Before, `poll` and `epoll` reported it writable with any byte free, while a nonblocking write of 4096 bytes or fewer still failed with `EAGAIN`. Programs that polled again spun, and `runtime.run` with byte `stdin` could hang for good, with its timers and `deadlineMs` stopped. An `EPOLLET` watch of a write end now reports once when a full pipe gets room, not after every read.

## 0.0.201

### Patch Changes

- a379279: The tooling command runner, which runs one program outside Waffle, no longer drops a stop. `raise(SIGSTOP)`, an unblocked `SIGTSTP` and the other ways to stop the program now fail with `ENOTSUP`, because nothing there could continue it. They used to report success and do nothing.
- 48ad490: Disposing a runtime now reports a volume that was detached while still in use and whose writes may not have been saved. If a background commit failed and the volume was then unmounted with `detach: true`, the unmount, the last close and `dispose()` all succeeded, and only an explicit `sync()` on a file or root still open could show the failure. The same happened when the volume's final commit failed after a program closed the last file on it. `dispose()` now rejects with that failure, as it already did for a volume that is still mounted. The volume is closed and its workspace lock released either way.

  A volume whose storage I/O Worker died now fails with that cause and its code, not with a general "Publication faulted" error. When a volume's close fails for several reasons, the error from `unmount()`, `close()` or `dispose()` names each of them.

- a15c9da: Breaking: the cooperative workspace takeover API is removed. `workspaces.requestTakeover()`, the `onReleaseRequest` and `releaseTimeoutMs` options of `workspaceOwnership` and `workspaces.open()`, and the `WorkspaceRelease*` types no longer exist, and one page can no longer ask another to give up a workspace. Use `joinWorkspace()` from `@waffle-os/runtime/workspaces` when several pages open the same workspace: one page leads and the others follow it, and a follower takes over when the leader closes. A hidden page frees its workspace by parking it (`workspaceOwnership.park`). To move a workspace by hand, dispose its runtime or close its session, then open it elsewhere; `onBusy: "wait"` waits for that.

  `createBrowserWorkspacesApi()` no longer takes options, since its only one named the takeover channel, and `createWorkspacesApi()` no longer takes a `takeover` dependency.

- 90a79be: `epoll_pwait` now restores the caller's signal mask when the host fails during the wait. Before, the call returned an errno but left its temporary mask installed, so signals the program had not blocked could stay blocked for good. A signal the restored mask lets through is delivered before the call returns.
- 1e84877: Keep a threaded `exec` from ending the process with status 1. A sibling thread that woke while the exec was being admitted could end with a status of its own, which became the process's before the new program ran. An exec refused because the process has a member process no longer disturbs its threads.
- debc8b0: A registered program that imports `runtime_gpu` now starts without a graphics session, and `runtime_gpu.open` returns `-ENODEV`. Calls on a connection return `-EBADF`, as for any unknown connection. Before, the program failed to start with `unsupported import runtime_gpu.open`, so a binary that can draw could not run headless. The same holds in every thread, in children started by spawn, exec or fork, and under a direct grant without `gpu`.
- 5472e2a: Guest JavaScript that replaces `RangeError`, adds `Symbol.hasInstance` to `Error`, or puts `RangeError.prototype` behind `Error.prototype` or `WebAssembly.Exception.prototype` can no longer make the runtime's process imports return `ENOMEM` for a process exit, a `siglongjmp` or an internal failure. Those throws now propagate. A failed allocation in Firefox, which throws a string and not a `RangeError`, now returns `ENOMEM` as it does in other browsers.
- 9d40f34: Give the main thread its own pending signals, as Linux does: `pthread_kill` to it and a `sigqueue` of the same signal are two deliveries, its own first. `timer_settime` and `timer_delete` discard the signal of an earlier expiry, and a timer's signal that is blocked stays pending even when it is ignored.
- 7274b06: Guests can now wait under a temporary signal mask with the new `runtime_proc.ppoll(in, out, nsubscriptions, nevents, sigmask)` import, which runs `poll_oneoff`'s subscriptions the way Linux's `ppoll` does: the mask holds for the whole wait, a signal it lets in runs its handler and ends the wait with `EINTR`, and the caller's mask comes back when the call returns, also after a host failure that has an errno. A signal that arrived while blocked, before the wait began, ends the wait too, so the "block the signal, check state, wait with the old mask" pattern behind `pselect` loses no wakeup. It works on the main thread and on secondary threads; a null mask waits exactly like `poll_oneoff`.
- 8f24c29: Disposing a runtime with an OPFS workspace no longer closes each OPFS file handle one at a time. After the final commit, the volume's handles go with its I/O Worker, and the workspace lock is released once the Worker's exit is proven. Firefox can finish freeing those handles a moment later, so the next owner's opens, removals and extent reclaims wait for them within the handoff budget. On a Firefox profile stored on disk, each handle close cost 20 to 90 ms, so a runtime holding a 64 MiB volume took 1.4 to 1.6 s to dispose. It now takes about 150 ms. Chromium and WebKit are unchanged.

  If the page cannot prove the I/O Worker stopped, closing the volume now fails with `EIO` instead of waiting forever, and the workspace's lock is never released in that realm again, whichever runtime or `workspaces` call held it. In that realm, later opens, `remove` and `eraseCorrupt` of that workspace fail with `EIO` at once; other realms find it open elsewhere. Removing a workspace waits up to the handoff timeout for handles the browser is still releasing from a stopped Worker, then fails with `STORAGE_HANDOFF_TIMEOUT`. Before, it failed with `NoModificationAllowedError` right away.

- 5cd5951: A hidden page whose workspace is busy now parks as soon as the workspace is free. Before, a commit or a collection that took longer than 1.5 seconds, or a workspace mount under way, ended the park for good, and the page kept its workspace locked until it was shown and hidden again. The kernel now holds programs' requests for at most 1.5 seconds per attempt, lets them run in between, and tries again until it succeeds, the page returns, or the runtime is disposed or loses its workspaces.
- 0bc54f6: Report end of file to a nonblocking pipe read while the relay finishes its last delivery. A reader that had taken every byte of a fully closed pipe could get `EAGAIN` instead.
- 33e6863: `ppoll` and `epoll_pwait` with a temporary signal mask now return what is already ready before they look at pending signals, as Linux does. Before, a pending signal that the mask lets in ran its handler and the call returned `EINTR`, even when a descriptor was ready. Now the call returns the ready events and the signal stays pending. A pending signal still wins over the timeout, and calls without a mask are unchanged.
- 99945e4: `joinWorkspace()` starts the runtime at once when no other page runs the workspace. Before, every joining page first waited 250 ms for a leader to answer. A page now asks the browser whether the workspace lock or the leader's lock is held and waits only if one is, or if the browser does not say. Who owns the storage is still decided by the workspace lock.
- a8855b9: Add `runtime_proc.prlimit`, which backs libc's `getrlimit`, `setrlimit` and `prlimit` for the calling process. `RLIMIT_NOFILE` starts at the descriptor table's 4096 and bounds new descriptors (`EMFILE`, and `EBADF` for `dup2` or a spawn file action past it). `RLIMIT_NPROC` starts at 33 and bounds the process's own threads (`EAGAIN`). Every other resource reports `RLIM_INFINITY` and keeps what a program sets. Raising a hard limit is `EPERM`. Children start with their parent's limits, may change them between `fork` and `exec`, and keep them across `exec`.
- b2175c3: A caught signal sent to a threaded process now reaches a thread that does not block it. When the main thread blocks it, the first other thread whose mask leaves it unblocked runs the handler, as on Linux, so `kill(getpid(), sig)` no longer waits forever in a program that blocks the signal everywhere but one worker thread. The choice is made again when a mask, a handler or the set of threads changes. `sigtimedwait`, `sigwaitinfo` and `sigwait` now work on any thread: they take a signal sent to the thread or to the process instead of failing with `EINVAL`. A signal sent to the main thread with `pthread_kill`, raised by it, or a `SIGPIPE` it blocks, stays the main thread's, job-control signals included. A default that terminates or stops the process now acts when any thread leaves the signal unblocked, so `SIGTERM` still ends a program whose main thread blocks it or has called `pthread_exit`. An ignored signal is dropped in the same case, so a handler installed later never sees it. Timer, `SIGCHLD` and terminal signals now wake the thread chosen to handle them.
- afcdafc: Declare the resource limit calls and `RLIMIT_*` constants, the `sched_*` and `pthread_*` scheduling calls, `memalign`, and `popen`/`pclose` with the calls that use their stream, in the Rust `libc` crate for Waffle.
- ab34bc9: Opening or creating a file beneath a directory descriptor no longer fails with `EBADF` because another thread was replacing that descriptor. A thread that read a descriptor slot while the filesystem Worker was partway through updating it took the slot for a closed one; it now asks the Worker. The same read could refuse a new socket or drop a descriptor from a fork child.
- b7a912c: `waffle()` builds every Worker as one file except the display service, whose WebGPU replay stays a lazy chunk. Commands no longer load a split Worker in stages, and an app no longer has to choose between fast commands and a lazy GPU. The `singleFileWorkers` option is gone: delete it, and any `worker: { format: "es" }` you set with it.
- cd460b8: Storage lost while a runtime starts, for example because the site's data was cleared as the workspace opened, is now reported like a loss after startup. `filesystem.ownershipLost` is `true` and `filesystem.onOwnershipLost` has run once with reason `"storage-lost"` before `ready()` rejects with the same error. Before, `ready()` rejected and nothing recorded the loss or its reason. A startup that fails because of a damaged volume, a busy workspace, a storage handoff that runs out or a failed storage I/O Worker still only rejects `ready()`. `onOwnershipLost` also no longer runs for a kernel report that arrives after disposal finished.
- 34cb577: When a secondary thread calls `exec`, the new program now starts with that thread's signal mask. It used to get the main thread's, so a program whose main thread had blocked every signal and called `pthread_exit` started with every signal blocked. Signals pending on the calling thread now stay pending in the new program instead of being dropped, and signals sent only to the old main thread end with it. A handler already due on the caller runs before the exec. Caught signals go back to their default action and ignored ones stay ignored, as before.
- 8f09906: `@waffle-os/runtime/tooling` now exports `admittedMaximumPages`, `THREAD_DEFAULT_MEMORY_PAGES` and `SHARED_MEMORY_MAX_PAGES`, the rule the runtime uses to choose a guest's shared memory maximum. Build tools can use it to size their programs instead of copying it.
- 77d5e34: Unmounting a workspace while a hidden page parks its storage, or while a returning page takes it back, no longer costs the runtime its other workspaces. Before, the closing workspace counted as a storage fault, so `onOwnershipLost` reported `"fault"` and the runtime's processes were lost. The unmounted workspace now leaves through its own close and can be mounted again, and the others park or resume.
- 57e3e00: Pin `waffle-computer/wasi-libc` `waffle-v0.4.28`: path-only descriptors (`O_PATH`), `statfs`/`fstatfs`, `sysinfo`, `getrandom`, the `mount` calls, `SIGRTMIN`/`SIGRTMAX` with `sigqueue`, `pthread_kill`, deferred `pthread_cancel`, pseudoterminal locking and `forkpty`, and thread names in `libc.a`. A claimed signal's raw record grows to 28 bytes and carries the sender's uid. The Rust `libc` bindings gain the same declarations, and new C and Rust fixtures compare these calls with native Linux.
- a9ce102: Pin `waffle-computer/wasi-libc` `waffle-v0.4.29`: `popen` and `pclose`, `getrlimit`, `setrlimit` and `prlimit`, `ppoll` and `pselect` that wait under their signal mask, the thread scheduling calls and `memalign`. A signal sent to a process whose main thread called `pthread_exit` now goes to a thread that is still running. The command runner answers the three calls the new libc adds. A program that defines its own static `pthread_getschedparam` or `pthread_setschedparam` must remove it, because the headers now declare both.
- 0f43fad: A file change no longer costs time for every open watch on its volume. The kernel files each folder watch under its folder and each file watch under its file, so a change visits only the watches it can reach. Recursive watches are still visited by every change. In a guest that creates 3,000 folders and watches each one before making the next, the creates took 1.6 to 3.9 s and now take 0.3 to 0.9 s, close to their cost with no watch open. What each watcher receives is unchanged.
- 2fb0e90: On macOS, the page and storage test runners now keep WebKit's OPFS inside each test's own profile. Fresh profiles on one origin no longer see each other's files, and runs no longer leave storage in `~/Library/WebKit/org.webkit.Playwright`.

## 0.0.200

### Patch Changes

- 47759c0: The CMake toolchain now passes the Waffle ABI flags (`-fwasm-exceptions` or `-fno-exceptions`, the Wasm setjmp/longjmp flags, and `-pthread` on `wasm32-wasip1-threads`) as mandatory compiler arguments instead of with `add_compile_options()`. A project that assigns a target's `COMPILE_OPTIONS` property outright, as OpenColorIO does, or that sets `CMAKE_C_FLAGS` or `CMAKE_CXX_FLAGS` on the command line, still compiles every source with them. Before, such targets lost Wasm exception handling, so their `catch` clauses never ran and a throw ended the program with `Uncaught WebAssembly.Exception`. C and C++ link lines now carry the flags once instead of repeating `-pthread` and the exception mode.

  Configuring an existing build directory with a different `WAFFLE_TARGET` or `WAFFLE_EXCEPTIONS` now stops with an error that asks for a fresh build directory, because CMake keeps the compiler arguments it recorded first.

- 066e6b2: After Chromium clears every storage type for the site, one create, sync handle open or removal through a handle from before the clear breaks the site's OPFS until the browser restarts. A volume now checks its storage before each retry of a contended file open, not only before the first attempt, an open waiting for a held `meta` stops with `storage-lost` once `meta` is gone, and a workspace catalog operation waiting for a held slot rejects with `OWNER_LOST` once the slot is gone. An `InvalidStateError` while resolving a volume's directories or `meta`, or the workspace catalog, now fails, through `workspaces` calls too, with the new `VfsError` code `STORAGE_RESTART_REQUIRED` and the browser's error in `detail`, instead of a generic I/O error. Retrying cannot clear it, so an application can tell the user to close every tab of the site and restart the browser.
- 65764cc: Add `runtime_proc.thread_exit`, which libc calls before it wakes `pthread_join`. An announced thread stops counting against its process's 32-thread limit at once, so a program that joins every thread at its limit can start as many again. The announcement also ends the thread's signal life: signals still pending on it are dropped and no handler runs on it afterwards. A spawn past a limit fails with `EAGAIN` at once. A spawn that finds no room for its image, under the page's 64-image limit or in the memory ledger, waits at most 5 seconds in total while an exiting image's Worker stops, and fails at once when none is stopping.

## 0.0.199

### Patch Changes

- b64a3d6: `@waffle-os/runtime` exports `RuntimeStartupStage` and `VfsErrorCode` as frozen values, so apps compare `stage === RuntimeStartupStage.Ready` or `error.code === VfsErrorCode.CorruptDisk` without copying the strings. A view that detaches with `term` and `gen` set to `undefined` now detaches the whole view, and a view that names a terminal copy it was never sent, or generation `0`, is revoked instead of ignored.
- 7e528d6: A runtime whose OPFS workspace is cleared or replaced under it, for example by Clear site data, now stops instead of checkpointing into deleted files. Before each checkpoint, and before it opens, creates or removes a volume file, the OPFS I/O worker reads the volume's `meta` through the handle it opened and compares it with every byte it read and wrote there. A missing or different `meta` fails the checkpoint without writing, rejects pending and later calls with `OWNER_LOST`, and reports `filesystem.onOwnershipLost` with reason `"storage-lost"`. Guest system calls that meet a lost volume end with `OWNER_LOST` too, and a loss during startup rejects `ready()` with `VfsOwnerLostError`.
- 6b33fe7: Followers of a workspace now see and type into the leader's terminals. `shareTerminal(terminal, { scrollbackBytes, title })` from `@waffle-os/runtime/workspaces` shares a terminal: the leader's UI attaches to its `local` end, and `lease.serve(grants)` and `lease.publish(state)` serve followers, whose `presence.view` lists `RemoteTerminal`s and reports changes to `onTerminalsChange`. Views get each terminal's recent scrollback, then live output within a 64 KiB window, and a follower that falls behind gets one reset instead of holding the leader up. Input is bounded to 16 KiB unacknowledged, attaching never resizes the terminal, and the last view to type decides its size. `createViewPort` takes `{ terminal, writable }` grants of shared terminals, and its views stay open until the runtime ends. `RuntimeViewGrants.terminals` replaces the old `TerminalCapability` markers, and `TerminalCapability` and `TerminalView` are removed.

## 0.0.198

### Patch Changes

- b2bc9d4: Guests can ask which filesystem a path or descriptor is on, and read system uptime, load and memory, through three new libc profile imports: `runtime_fs.fd_statfs`, `runtime_fs.path_statfs` and `runtime_fs.sysinfo`. tmpfs reports its byte budget, procfs `PROC_SUPER_MAGIC`, `/dev` tmpfs and `/dev/pts` devpts, a host mount the host's own answer, and pipes, sockets and event descriptors Linux's pseudo filesystems; `f_flags` carries the mount's read-only, `nodev` and `noexec` flags. `sysinfo` reports the same uptime, loads, memory and task count as `/proc`, without a mounted procfs, with memory scaled by `mem_unit` as 32-bit Linux does.
- 2b205ea: A thread of a threaded program can now send a signal to one other thread of its process with the new `runtime_proc.thread_kill(local, sig)` import (Linux `tgkill`). Each secondary thread keeps its own pending signals beside its own mask: a caught signal runs its handler on that thread and interrupts the thread's blocking waits (`read`, `poll`, sleeps, `epoll_pwait`, `waitpid`, condition-variable waits, `pause` and `sigsuspend`) with Linux's restart rules, a blocked signal waits for that thread to unblock it, `SIG_IGN` discards it, and a default action ends or stops the whole process. `sigpending`, `claim_signal`, `sigsuspend` and `pause` now work on secondary threads.
- a9b43e5: A process can run 32 secondary threads, up from 4, and a page 64 thread images, up from 8; the 33rd `pthread_create` in a process and any spawn past the page cap answer `EAGAIN`. `sysconf(_SC_NPROCESSORS_ONLN)`, `/proc/cpuinfo` and `/proc/stat` report `navigator.hardwareConcurrency` up to 16 processors. The filesystem kernel admits one RPC lane per thread image beside its 30 process-image lanes, and each process directory row holds 32 thread ids.
- 2e217bf: A hidden page can park its persistent workspaces so another tab can open them while its processes stay in memory. `workspaceOwnership.park` chooses when: `"auto"` (the default) parks on engines that freeze hidden pages (iOS and touch-only Android), `"hidden"` parks on every hidden page and `"never"` syncs instead; every policy tries to park on entry to the back/forward cache. A park commits, closes the volume's OPFS handles and releases the workspace lock, and `runtime.filesystem.state.parked` is `true` meanwhile. Back on screen, the runtime resumes in place when no other owner wrote the workspace, proven by a 16-byte open-intent token each writer stamps in `meta` before its first change. Otherwise `filesystem.onOwnershipLost` now receives an `OwnerLoss` whose `reason` is `"superseded"`, `"storage-lost"` or `"fault"`.
- b76f446: `joinWorkspace(id, { start })` from `@waffle-os/runtime/workspaces` lets tabs share one workspace: the page whose runtime holds the workspace leads, other pages follow and start nothing, and when the leader closes, crashes or parks, the first visible follower boots the workspace from disk. Hidden pages never start a runtime, a starting page yields to a leader it hears, and a page waiting on a frozen tab's storage reports `suspended-leader`.

## 0.0.197

### Patch Changes

- ee63d37: Guests can open path-only descriptors, as Linux's `O_PATH` does: `runtime_fs.path_open_mode` takes the `O_PATH` oflag (128), and spawn file actions open path-only for libc's `O_PATH`, `O_SEARCH` and `O_EXEC`. The descriptor names an inode without opening it, so a FIFO does not wait, `/dev/ptmx` allocates no terminal and a mode-`0000` file opens. It answers `fstat`, `fchdir`, `readlinkat(fd, "")` and use as a `*at` directory, and every other descriptor call fails `EBADF`. It survives `dup`, fork, exec (subject to close-on-exec), threads and spawn.
- d719c8f: Pseudoterminals match a Linux devpts mount. Opening a locked slave or calling `TIOCGPTPEER` on a locked pair fails with `EIO`, and `TIOCGPTLCK` reads the lock. `/dev/pts` lists `ptmx` and every allocated pair, and `/dev/pts/ptmx` is a root-only clone of `/dev/ptmx`. Slaves, `/dev/ptmx` and `/dev/tty` belong to the tty group (gid 5), slaves start at mode `0620`, and a slave's owner can change its mode with `chmod` or `fchmod`.

## 0.0.196

### Patch Changes

- bddb518: Every process reads `CLOCK_MONOTONIC` from runtime boot, the same zero `/proc/uptime`, `btime` and process start times use. A guest started seconds after boot now reads seconds rather than milliseconds, readings exchanged between processes keep causal order, an absolute monotonic deadline set in one process fires at the same instant for another, and `ps` no longer prints a negative elapsed time.
- d8c68f6: An OPFS workspace close now completes on the I/O Worker's reply. A Worker that is still closing handles is no longer reported as "OPFS I/O worker close timed out" 1.5 seconds after it started; the close fails only when the Worker stays silent for a full queue wait.

## 0.0.195

### Patch Changes

- 1c7a7ac: The tooling command runner runs threaded guests on Waffle's kernel under Bun as well as Node 26, and its tests run every kernel-path case, including the CMake emulator project, under both. Its stock Preview 1 host refuses Bun with `StockHostUnavailableError` (status 126 from the CLI) instead of losing the guest's exit status and post-exit checks such as `--require-clock-read`.
- 4f48f66: Report a damaged OPFS volume as `VfsError` code `CORRUPT_DISK` instead of `EIO`, including a volume whose extent files remain with no `meta` file after a partial site clear, or whose extent file is missing or too short for a committed block. A failed read of the root record keeps its own error (`STORAGE_HANDOFF_TIMEOUT`, `EIO`, `STORAGE_UNAVAILABLE`) instead of becoming a corrupt-disk verdict. Add `workspaces.eraseCorrupt(name)`, which erases a named root whose mount fails `CORRUPT_DISK` so the next boot formats it fresh; it takes the workspace lock without waiting and refuses a volume that opens (`EINVAL`), a newer build's volume (`UNSUPPORTED_FORMAT`) and catalog ids (`EINVAL`). A reclaimed extent file that cannot be removed now fails the reclaim, so diskfs keeps the extent `RECLAIMING` and the next mount removes it.
- 33cfe9c: devfs now has Linux's `/dev/fd`, `/dev/stdin`, `/dev/stdout` and `/dev/stderr` symlinks into `/proc/self/fd`, and `readlink("/proc/<pid>/fd/N")` returns the text Linux prints: `/dev/pts/N`, `/dev/ptmx`, `/dev/tty`, `pipe:[N]`, `socket:[N]`, `anon_inode:[eventfd]` and its siblings, device names, and the open file's path (or ` (deleted)`). `/proc/<pid>/cwd` and `/proc/<pid>/root` are new, and pipes and sockets report a non-zero `st_ino` that both pipe ends share. `stat` and `access` of a descriptor name, spelled out or reached through a symlink such as one to `/dev/stdout`, reach the caller's own descriptor; `access` checks the permission its inode grants.
- 6e54fa5: Prepare, store and load programs up to 256 MiB. Wafflify reads modules up to 256 MiB and builds its output at its exact size, so a 150 MB module peaks at under four times its size in the tool's memory instead of seven. The tool's memory is now sized for each module and charged to the page's shared-memory budget at that size: a page that cannot afford it refuses the launch as out of memory, and a module the tool cannot prepare within wasm32 fails with `WafflifyMemoryError`. The admitted-module store keeps entries up to 256 MiB, so a large program launches from the store after a reload.
- 37ff8ed: Guests can call `sigqueue(pid, sig, value)` through the new `runtime_proc.sigqueue` import. It is refused exactly where `kill` is refused, and the receiver reads `SI_QUEUE` with the kernel-filled sender pid and uid and the caller's value through `sigtimedwait`, `signalfd` and `claim_signal`.
- 4f3bc21: An OPFS workspace now waits out a previous owner's open file handles for up to `workspaceOwnership.handoffTimeoutMs` (default 20 seconds) per file, replacing the fixed three-second and one-second windows. Aborting `workspaceOwnership.signal`, disposing the runtime or closing the volume ends the wait at once. On WebKit, a one-time probe confirms that `InvalidStateError` means contention before it is waited out; elsewhere that error fails at once with `EIO`. Startup now reports the `lock-waiting`, `lock-acquired`, `storage-handoff` and `storage-ready` stages, and a wait that runs out after startup fails with `EIO`.
- 07dd0a9: Under a bounded `declareSharedMemoryPlatform` declaration, the thread images of a threaded process draw on their process image's one 64 MiB control quota instead of each charging its own, so a process's ledger headroom no longer grows with its thread count. The shared guest backing's fence settles the quota once every image stopped, and a backing whose fence fails keeps it as debt. The default unbounded policy is unchanged.

## 0.0.194

### Patch Changes

- 5036470: Under Bun, `nodeWorkers()` starts Bun's own Workers. A guest that started a second thread now settles its exit status there; before, its result never settled because the runtime waited for a Worker exit event that `node:worker_threads` threads do not dispatch under Bun.
- 367d251: The tooling command runner (`wasiCommandPath()`) runs guests that import their memory, including `wasm32-wasip1-threads` programs and their threads, on Waffle's kernel through `createRuntime` with one read-write host directory. Without `--cwd`, the guest starts in the guest path of the host working directory when a `--dir` covers it, so the runner works as CMake's `CMAKE_CROSSCOMPILING_EMULATOR` for build-time generators.
- 6074a54: Admit shared guest memory up to 3.75 GiB. A declared maximum above 256 MiB is kept when the image's initial memory exceeds its default (32 MiB threaded, 256 MiB otherwise), still bounded by the page's reservation ledger; stock declarations keep their current defaults, and `verifyWasiGuest` enforces the same rule at build time. Preview 1 imports now read guest addresses, lengths and counts as unsigned, so argument and environment vectors, `random_get`, `fd_fdstat_get`, `fd_seek`, `fd_tell` and regular and synthetic file `fd_read`, `fd_write`, `fd_pread` and `fd_pwrite` work above 2 GiB, and an iovec array that does not fit in memory is `EFAULT`.
- 1d8c389: Report OPFS `NoModificationAllowedError` contention that outlasts the handoff window under a held workspace lock as `VfsError` code `STORAGE_HANDOFF_TIMEOUT`, with a `detail` carrying the browser's error name, message and OPFS file, instead of `WORKSPACE_BUSY`. `WORKSPACE_BUSY` now means only that the kernel mount was refused the workspace Web Lock. A final `InvalidStateError`, catalog-file contention and contention on an extent opened after its window fail `EIO` naming the file and the browser's error, and a kernel-internal `EBUSY` stays an errno.

## 0.0.193

### Patch Changes

- c6a010d: Guests can call `wgpuSurfaceGetCapabilities`: the reply lists the presentable formats with the browser's preferred canvas format first, the supported texture usages, FIFO presentation and the opaque and premultiplied alpha modes. Configuring a surface in the preferred format lets the browser present it without a format conversion.

## 0.0.192

### Patch Changes

- 1c20f8a: Inherit `commandGraphics` from booted PID 1 into children and descendants spawned under `runtime.boot(..., { graphics })` while preserving per-command `hostGraphics` isolation under synthetic library roots.
- 7652f0e: Wait for any in-flight non-threaded continuation `runStagePhase` before running rollback resource release and context fencing so an asynchronous page refusal (`ENOMEM`/`EAGAIN`) cannot race ahead of `stageContext` and leak a staged child context or pipe writer hold.
- a7217e7: Pin `waffle-computer/wasi-libc` `waffle-v0.4.27` (exposing `<sys/epoll.h>`, `<sys/eventfd.h>`, `<sys/timerfd.h>`, `<sys/signalfd.h>`, `POLLRDHUP`, `CLOCK_BOOTTIME`/`_ALARM`, and sealed `memfd` flags), add command-harness stubs for the new `runtime_proc` event and epoll imports, and add Rust `libc` ABI parity and compiled C differential Linux-parity coverage.

## 0.0.191

### Patch Changes

- 889476f: Add kernel `epoll` (`runtime_proc.epoll_create1`, `epoll_ctl`, `epoll_pwait`) and end-to-end `POLLRDHUP`/`EPOLLRDHUP` support across sockets, pipes, FIFOs, TTYs, `eventfd`, `timerfd`, `signalfd`, and nested `epoll` instances, backed by a lazy 96 KiB page-allocated `SocketEpollSlab` between `waffle-net` and `waffle-fs`.
- e93c248: Keep WASI preopened directory descriptors non-close-on-exec on `F_SETFD(FD_CLOEXEC)` so unmodified POSIX login shells (such as `bash --login`) and descriptor-hygiene loops do not drop the root preopen across `execve`.

## 0.0.190

### Patch Changes

- 4efcba7: Bind the booted PID 1 root's filesystem context to `taskPid = 1` on adoption commit so `RuntimeLocalListener` peer credentials, `/proc/self`, and POSIX lock ownership report PID 1 on initial boot and across `exec`, while keeping library-mode synthetic roots unbound.
- 1766fdf: Add unified wait engine and kernel `eventfd`, `timerfd`, and `signalfd` primitives (`runtime_proc.eventfd`, `timerfd_create`, `timerfd_settime`, `timerfd_gettime`, `signalfd`) with bounded event-notify slot signaling, full `dup`/`fork`/`exec`/`SCM_RIGHTS` inheritance, and WASI grant enforcement.

## 0.0.189

### Patch Changes

- 8ea15f5: Add PID 1 boot primitives (`runtime.boot`), race-free POSIX orphan reparenting with live `getppid()`, logical PID 1 signal protection and boot-mode `kill(-1, sig)`, `/dev/console` and guest-owned boot PTYs with finite `closeAndDrain()`, `runtime_fs.sync`, `runtime_proc.reboot`, and pin `waffle-v0.4.26`.
- 938dc36: Add Linux `memfd_create` flag and seal parity (`MFD_NOEXEC_SEAL`, `MFD_EXEC`, `MFD_HUGETLB`, `F_SEAL_EXEC`, raw `/proc/<pid>/fd/N` target bytes, and `0777`/`0666` initial modes) and `RuntimeLocalListener.createMemfd` for immutable sealed read-only memfd transfer handles.
- 3771476: Add consumer-agnostic `runtime.filesystem.registerLazyPaths` for on-demand path and prefix materialization across VFS lookups, opens, probes, and executable leases, with per-waiter cancellation and end-to-end `exec_access` cancellation.

## 0.0.188

### Patch Changes

- fea4f10: Add POSIX `runtime_proc.sigtimedwait` host ABI import, masked pending-signal claim (`takeMaskedPendingSignalWithInfo`), blocked-signal park wakeups, and blocked POSIX timer signal claiming for `sigtimedwait`/`sigwaitinfo`/`sigwait`, and bump the pinned Waffle `wasi-libc` sysroot to `waffle-v0.4.25`.

## 0.0.187

### Patch Changes

- aa6be00: Isolate code-split browser Worker entrypoints (`fs-worker`, `process-owner-worker`, `display/service-worker`) behind thin dynamic-import bootstrappers so split-chunk Vite builds (`singleFileWorkers: false`) never emit exports from Worker entries or back-import a Worker entry URL from dynamic chunks, fixing worker re-evaluation on iOS Safari (WebKit Bug 324459).
- ad22065: Latch host page-runner containment failure whenever a page task outlives its host body teardown boundary so a late `task-end` settlement cannot clear `uncontainedPageWork()` and let `interruptedFinish` run `cleanup-finish` and mark `runComplete`.

## 0.0.186

### Patch Changes

- 372468c: Admit multi-threaded WebGPU processes with pre-shared single-connection transport backing, per-thread graphics attachment ports, full-import `runtime_gpu.completions()` reader exclusion (`-EBUSY`), and decoupled threaded runtime memory admission up to 256 MiB bounded by the page reservation ledger.

## 0.0.185

### Patch Changes

- 588b410: Ensure `DisplayService` always emits `gpuOpened` for admitted primary GPU connections even when the guest closes the connection before notification runs.
- 6b1bd93: Refresh pinned relay WebSocket (`ws` 8.23.2) and runtime Rust/dev dependencies (`socket2` 0.6.7).
- 8eb21c9: Keep absolute and relative paths working after a profiled command closes or replaces its root preopen. Threads share the narrowed root rights and fork children inherit an independent copy. Build C and C++ commands with WASI SDK 35.0 and Waffle libc 0.4.24.
- 01cb2ac: Expand WebGPU browser enum tables across texture formats, vertex formats, feature names and dual-source blend factors, update callback future policy to guest-local future IDs, emit checked C wire encoders and decoders in `waffle_gpu_wire.h`, publish pinned GPU and Wayland SDK build inputs in `@waffle-os/runtime`, and add opt-in `WAFFLE_MAX_MEMORY` to the CMake toolchain.

## 0.0.184

### Patch Changes

- ccb5e90: Speed up small anonymous pipe transfers by mapping eligible rings in child and sibling workers. Reads skip unused writer slots, and each transfer sends one wake notification.
- f3c338b: Fix a race during pipe page reuse by reading the physical page ID and its lap together in one atomic load.
- 0d3df25: Pipes reclaim writer slots and mapped pages after a Worker is confirmed stopped. Concurrent writers in one process can share a pipe without overwriting each other's bytes, and competing readers preserve write order.
- 06c35aa: `SupervisorOptions` now requires a process table and every hook, including all five
  `ProcessRetirementOptions` hooks. Node callers that construct `ProcessSupervisor`
  directly must supply the table and wire the hooks to their process owner and host
  when updating the runtime.

  The supervisor no longer falls back to standalone exec or signal delivery for
  managed processes. Job-control signals require a process owner. A live ownerless
  target returns `ENOTSUP` unless a pending `SIGKILL` takes precedence.

- 0d4b767: Keep a threaded program's trap diagnostic on stderr when another thread reports the exit first.
- 117fac2: Use Waffle libc 0.4.23 for explicit pthread exit and cleanup. Report up to four online CPUs through sysconf and procfs so automatic pools fit the per-process thread limit. Program tooling can now build, verify and stage continuation fork programs, including pthread commands.

## 0.0.183

### Patch Changes

- 336e416: Add authoritative fenced fork snapshots with incarnation-matched descriptor bindings and cut-time caller signal-mask and disposition capture.
- 607bca9: Share immutable copy-on-write pending-block snapshots across concurrent diskfs revision pins instead of cloning the full pending-block map on every read, and skip pending-block pinning and B+tree allocation for inline-only files.
- 9629a3e: Fix `DiskfsDriver.withOpRollback` leaving stale entries in `pendingBlocks` when an op allocates a block and rewrites it in place (directly or across nested rollback scopes) before rolling back.
- e4e0370: Add `DisplayGpuClient.signal`, which aborts when that GPU connection ends, and report the connecting image's `generation` and `graphicsEligible` on a local service's `accepted` event, captured at connect time.
- b6d265c: Fix `SCM_RIGHTS` transfer quota leaks on `releaseTransferFds` faults and prevent `LocalService.send` from wedging `client.send` or emitting duplicate replies on throws and concurrent closes.
- 0201588: Validate HTTP/1.1 request and upgrade serialization fields per RFC 9110/9112, reject control characters in response status text, treat `205 Reset Content` as bodyless across parsing and loopback fetch, add `PreviewRequestOptions.host` (exported from `@waffle-os/runtime/adapter/net`), and harden root preview host relays with `server.request` non-draining teardown, cancellable upload body reads, `headTimeoutMs`, guarded `Response` construction, and resilient exchange post/close handling.
- e57ad48: Remove same-origin mounted preview mode (`@waffle-os/runtime/preview/sw`, `createPreviewServiceWorker`, `MountPreviewOptions`, `PreviewRouter.onMessage`, and mounted socket/request frames) so `@waffle-os/runtime/preview` supports separate-origin root previews only. Keep `activated()` exported from `@waffle-os/runtime/preview`, simplify `PreviewOptions` to `{ originForPort(port: number): string }`, and handle browsers where `Request.prototype.body` is `undefined` (Firefox) in `PreviewHostRelay.fetch`.
- abf29ec: Enable continuation fork from a threaded command's main thread or a pthread. The child resumes only the caller and can exec or exit. Pin Waffle libc 0.4.22.
- 35e2f34: Threaded programs now reserve 12 additional bytes of shared control memory per Worker. A thread waiting for filesystem input can acknowledge a job stop before data arrives. Threaded `fork()` remains unavailable.
- 4eddce1: Wake blocked POSIX and OFD readers when a queued request downgrades an overlapping write lock.
- dde4373: Keep shared file offsets unchanged when a read reply is discarded or an append writes no bytes. Report streamed writes under the names they had before a concurrent rename or unlink.
- ea66f52: Keep shared file mappings in request order across the last unmap. Retiring a producer now cancels queued attaches so they cannot leave a live mapping behind.

## 0.0.182

### Patch Changes

- 4708d89: Present software frames with Canvas 2D when the display worker cannot create a WebGL2 context.
- b99227c: Keep software frames at their requested size under memory pressure. Report `surface-unavailable` when the display worker cannot create either a WebGL2 or Canvas 2D context.
- eb1048d: Retry rooted `readFile` when successive renames replace a host file during the read.
- 381e628: Wafflify can prepare supervised pthread commands that import the fork intrinsic. The loader checks both entry points and the guarded shared-memory initializer before instantiation. Live fork still requires a private command.

## 0.0.181

### Patch Changes

- 920444c: Build and verify Wasm programs from an installed runtime with `@waffle-os/runtime/tooling`. Recipes can use an external Wafflify compiler, stage JSON metadata without TypeScript references, and run guests under Node with a fixed realtime clock.
- faab0cb: The page runner now accepts only OPFS directories for workspace allocations. Pass `{ kind: "opfs-directory", name }` when reporting a workspace. The storage suite uses the `waffle-` prefix for its test directories.
- 62c7afa: Remove the unused internal process broker method `releaseLegacyJob`.
- 1b6e797: Update `@waffle-os/runtime` package README entry points and links.
- c7409ca: Point the shared-page reuse comment to the memory group lifetime contract. Runtime behavior is unchanged.

## 0.0.180

### Patch Changes

- 72729d8: Threads now see changes to `O_NONBLOCK` on a shared anonymous pipe end, including changes made through a duplicate. An empty read or full write that would block returns `EAGAIN` until a thread clears the flag.
- 5761fba: `FilesystemClient` from `@waffle-os/runtime/adapter/worker` gains `openAsync(path, { access, directory })` and `releaseAsync(handle)`. They open a path as the caller's own descriptor and close it without blocking, so a page's main thread can open a file to hand to a spawned program. A relative path resolves against the process's working directory, and the handle records the opened node's real kind.

  A blocking `release` now ignores a failed close only when the kernel refused it because the descriptor was already closed or replaced (`EBADF`), or when the lane's owner is gone. Any other failure throws instead of leaving the descriptor open: a busy lane, an interrupted attach, a transport mismatch, or a page thread refusing `Atomics.wait`. `close()` releases its cached directories in one request and closes the client even when that request fails.

- bb5f451: The libc profile can now open a file with close-on-exec already set. This keeps a concurrent spawn from inheriting the file. Programs built with a sysroot that sets the flag in a second call need to be rebuilt with the updated libc.
- 3ae74b1: Pin both Preview 1 sysroots to `waffle-v0.4.17`. Rebuild commands with this libc to apply `O_CLOEXEC` when the file opens, so a concurrent spawn cannot inherit the descriptor before the flag is set.
- b583471: When no filesystem has an entry at `/dev/null`, `path_filestat_get` of `/dev/null` now reports a character device. It used to return `ENOENT`, so `stat /dev/null` and `test -c /dev/null` failed in a guest whose open of the same path worked. It now reports what `fd_filestat_get` of an opened `/dev/null` reports, with or without the follow flag and through any path spelling or symbolic link that reaches it: device number 1:3, mode `0666`, size 0 and one fixed inode.

  The `fd_filestat_get` side applies with or without devfs. An opened `/dev/null` now reports that inode and mode `0666`, where it reported inode 0 and no mode. With devfs mounted, `path_filestat_get` still reports devfs's own `/dev/null` node.

- 7ce6e18: If a disk mount's final commit takes longer than ten seconds, unmount returns `EIO` and leaves the mount in place for retry. Other filesystems can then process queued mutations even if storage never responds.
- 7d11afc: Browser runner teardown no longer fails while a browser helper left behind by its exited leader is still exiting, for example while it writes a core dump. When the 15 s grace ends and every helper left is inside `do_exit` (or has a core dump in progress), teardown waits for them until 40 s from the start of the wait. A standalone `BrowserRunnerLifecycle` cleanup keeps that wait inside its 60 s fence, so a helper that never finishes exiting fails teardown with its own error and process listing. A helper that is not exiting still fails teardown at 15 s.
- 8419f0f: `BrowserRunnerLifecycle` keeps its scratch under `STORAGE_SCRATCH_ROOT`, in place of a fixed machine path. When that is unset it uses the system temp directory if its path is short enough for a browser `TMPDIR`, else `/tmp`; on macOS, whose per-user temp directory is too long, that means `/tmp`. A scratch path over the browser's 48-byte `TMPDIR` limit fails with the root's byte budget (39 bytes, after the `/w-XXXXXX` suffix): it names `STORAGE_SCRATCH_ROOT` when the root came from the default, and the root itself when the caller passed one.
- 6ba5933: The interrupt rewriter refuses a `ref.null` heap type or a block type written as a padded LEB33. The binary format encodes abstract heap types, the empty block type and value block types in one byte.
- 12bc24b: The package metadata and the program-tool preparation now name `waffle-computer/kernel`, where the repository lives.
- b7b3ea5: When a fatal signal ends a command's parent, the command now returns its leader's exit status even if cleanup has already removed the job. This also applies to commands running on a host terminal.
- c86b1bb: Programs linked with Waffle's continuation fork object can now run after preparation with `wafflify process`. Calling `fork()` returns `-1` with `errno` set to `ENOSYS`.
- ae400a3: Replace the retired `runtime_proc.cwd` startup snapshot with an immutable per-image `runtime_fs.cwd_route() -> i32` contract, harden live root identity checks across sibling threads and paired hard links, link the shared process profile across profiled commands, and pin `wasi-libc` `waffle-v0.4.18`.
- 105b014: `fstat` of an opened `/dev/null` reports the filesystem's `/dev/null` node when it is a character device numbered 1:3, such as devfs's, so it agrees with `stat` of the name, as on Linux. With no such node, because there is no entry or the entry is something else such as a regular file, it still reports the runtime's own null device.
- 1f5abdf: devfs now has `/dev/full` and `/dev/random`, as Linux does. `/dev/full` reads zeros and fails every write with `ENOSPC`; `/dev/random` reads random bytes and accepts writes, as `/dev/urandom` does.
- c960981: A guest's `O_TRUNC` open of a devfs device such as `/dev/zero`, `/dev/full` or `/dev/urandom` now succeeds and leaves the device alone, as on Linux, instead of failing with `EINVAL`; a following write to `/dev/full` fails with `ENOSPC`. `pread` of `/dev/zero` or `/dev/full` now fills the buffer with zeros instead of reading nothing. A `FileSystem` passed to `new Wasi({ fs })` now applies `O_TRUNC` itself: `retain`, `reopen` and `create` receive it as `truncate` in their intent, and `Wasi` no longer calls `resize` for it.
- ec1ffed: Preview 1 now reports open devfs devices as character devices across duplicates, threads and inherited descriptors. Empty writes to `/dev/full` fail with `ENOSPC`, and seeks on `/dev/null`, `/dev/zero` and `/dev/full` return zero.
- c492c4e: A zero-byte `pwrite` to `/dev/full` now fails with `ENOSPC`, as it does on Linux. The call leaves the shared file offset unchanged.
- bad1552: Programs now get each character device's Linux number in `st_rdev`, so two character devices can be told apart: `/dev/null` 1:3, `/dev/zero` 1:5, `/dev/full` 1:7, `/dev/random` 1:8, `/dev/urandom` 1:9, `/dev/tty` 5:0, `/dev/ptmx` 5:2 and `/dev/pts/N` 136:N. A terminal with no pseudo-terminal behind it, such as the page's own stdio, reports the console's 5:1. Tools such as GNU `cmp` compare `st_rdev` to tell whether two character devices are the same file, and with every device at 0 they would take a terminal stdout for `/dev/null`. The libc profile's extended filestat grows from 88 to 96 bytes to carry the number, flagged by bit 4, so `fd_filestat_ext` and `path_filestat_ext` now require `buf_len == 96`, and the host interface is 7. A guest linked against an older sysroot passes 88 and gets `EINVAL`, so rebuild it against `waffle-v0.4.11`.

  The pinned wasi-libc is now `waffle-v0.4.11`, which reads the number into `st_rdev` and makes `poll` report a pipe whose writers have closed and whose buffer is empty as `POLLHUP` alone, as Linux does, instead of `POLLIN | POLLHUP`. A host-supplied pipe `Stream` must report its queued bytes in `Readiness.nbytes` while readable, or `poll` takes it for drained.

- dd20381: Diskfs now checks 32 blocks at a time when looking for reclaimable space. This shortens the part of garbage collection that scans large volumes on the filesystem worker.
- 21548ae: Consolidate display and GPU worker ownership under `browser/display/service-worker.ts` (exported as `@waffle-os/runtime/workers/display` and configured via `workers.display`), keeping one display-owned visible surface registry with lazy WebGPU replay loading, 32/image and 64/runtime software surface ceilings with pixel-memory accounting, a shared WebGL2 SHM presenter (`XRGB8888` and premultiplied `ARGB8888` with retained partial damage), and a page-coordinated `requestAnimationFrame` revision latch API on `RuntimeDisplay`.
- 47f661e: `FilesystemDriver` gains two optional hooks. `openDescription(context, inode, access)` runs before the VFS builds a new open file description, from an open by name or a reopen of a descriptor, and a rejection fails the open. `closeDescription(inode, access)` runs at that description's final close with the access captured at the open. Descriptions shared by `dup`, fork, spawn or descriptor passing call neither hook. Drivers without the hooks open exactly as before.

  `ContentRoot` gains `reusable`. A driver sets it to `false` when a revision's file identity and content version do not prove its bytes. Exec then reads such a revision on every run instead of reusing the module compiled for an earlier capture; identical bytes still share one compiled module.

- 19544b4: An empty `write` to `/proc/self/comm` clears the process name. The same call on another process's descriptor returns `EINVAL`, or `ESRCH` if the process has been reaped. Empty `writev` calls and truncation leave the name unchanged.
- 12442d7: `runtime_proc.write` now reports socket errors even when writing zero bytes. After `shutdown(SHUT_WR)` on a kernel socket, an empty write returns `-EPIPE` and raises `SIGPIPE` under the usual signal mask and disposition. Empty pipe writes still return 0.
- 461006d: An empty send or write on a socket whose sends are shut fails with `EPIPE` and raises `SIGPIPE` unless `MSG_NOSIGNAL` is set, as on Linux. A TCP socket whose peer reset it reports `ECONNRESET` first, without `SIGPIPE`, and fails with `EPIPE` after that. It used to return 0 after a reset or a Unix stream peer's close, and an empty write never raised `SIGPIPE`. A connected socket's empty send still returns 0.

  `fd_write` cannot tell an empty `writev` from an empty `write`, so an empty `writev` on such a socket also fails with `EPIPE` and raises `SIGPIPE`, where Linux returns 0.

- 6e70fb2: Exec and spawn carry a pipe end that a lane reaches only through the kernel's relay by its kernel slot, so a child or exec successor started from that lane keeps the end open with a ring reference of its own. A rolled-back exec releases the references its successor took.
- 86072e3: A process service whose `exec` throws a value that cannot be inspected, such as a revoked proxy, now gives the guest `-EIO` with a spawn diagnostic instead of trapping its `runtime_proc.exec` call.
- e8e64dd: During `exec`, `/proc/<pid>/cmdline` and `/proc/<pid>/status` now show the new program as soon as the old one retires. Readers could briefly see an empty command line and the old name.
- 86c7eb1: Exact exec now takes the descriptor table and working directory from the filesystem kernel after executable lookup. If the built-in Preview 1 launcher cannot reserve memory for the new image, exec returns an error while the caller can still run.
- 9db1f35: `fchmod`, `futimens` and direct directory `chmod`/`utimes` now publish their watch change before the next mutation can, so watchers see metadata changes in commit order.
- f832f51: A descriptor name with a leading zero, such as `/dev/fd/03` or `/proc/self/fd/03`, now names no descriptor and gives `ENOENT`, as on Linux, in `open`, `stat` and `posix_spawn` open actions. It used to name descriptor 3.
- d037f94: Reopening a file on a read-only mount through `/dev/fd/N` or `/proc/self/fd/N` for writing or with `O_TRUNC` now fails with `EROFS`, as on Linux, instead of `EACCES`.
- 5e3209a: The browser process broker now reports each failed process fence to `onError` once during suspension, including when the supervisor is still loading or the process owner has failed. Disposal still rejects with the failure.
- cb127ae: A process fence, thread fence, owned-job cleanup or external launch handle that throws partway now keeps every part it had already started joined, so an earlier part's failure is observed instead of surfacing as an unhandled rejection.
- 6e9c46d: Exec, spawn and fork carry a FIFO end by its kernel slot, so a child, an exec successor or a fork child reads and writes it as the opening process does. The other side sees end of file or `EPIPE` only when the last copy in any process closes.
- 38483e5: `open()` on a FIFO now follows POSIX instead of failing with `ENOTSUP`. A read-only or write-only open waits for the other side, `O_WRONLY | O_NONBLOCK` with no reader fails `ENXIO`, `O_RDWR` and a nonblocking reader open at once, and a reader sees end of file only once no writer is open. A signal ends a waiting open with `EINTR`, or restarts it under `SA_RESTART`, and a job stop stops the opener. Only the process that opened a FIFO end can use it for now: spawn and exec refuse a FIFO end with `ENOTSUP`, as they refuse every relayed end. A process Worker whose endpoint relay fails to load now reports that and runs no guest code.
- ce4125d: A guest's `stat` and `fstat` report `st_dev`. Each filesystem instance (the root store, each tmpfs mount and procfs) takes its own device number on major 0, so the mount roots, which all have inode 1, are no longer the same file to a guest that compares device and inode. devfs keeps the reserved 0:2, which a terminal's descriptor reports too, so `fstat` and `stat` of `/dev/pts/N` agree. The synthetic `/etc` files and `/dev/null` with no filesystem entry share 0:1.
- 8bd1945: A guest can request a null handle for a closed standard descriptor without a filesystem preopen. Existing input, output and error bindings stay intact.
- 0f268f8: Abort continuation child activation when restore control records a late failure before guest entry.
- d2d38af: Keep continuation restore control clear until the page records pre-ready child restore failures so rollback preserves the child failure cause instead of racing with the owner's control-word poll.
- ef3c43b: Internal: the filesystem kernel's per-context table is now named `FsContextTable`, and its unused `execProcess` method is gone. An exec stages a successor context and retires the old one. No public API changes.
- 9ec6923: `fstat` of a pipe, such as a program's stdin or stdout when the runtime pipes it or either end of `pipe()`, now reports `S_IFIFO`, as on Linux, instead of an unknown file type. `stat` of `/dev/stdin` or `/dev/fd/N` naming a pipe follows the name to the pipe, so `test -p /dev/stdin` sees a FIFO too.
- 29bc81b: Allow command trees to open WebGPU on demand. Give each surface independent frame credit and let a compositor publish a staged frame by ticket.
- 3902992: When a thread closes or replaces a descriptor during a Preview 1 or `runtime_fs` call, the call keeps using the file or directory it acquired. An exclusive create can finish after its directory number changes, and a blocked pipe read can still receive bytes from the original pipe.
- 2727aee: Keep the selected open file description alive throughout `fd_fdstat_get`, seek, and related descriptor operations so a concurrent close or renumber cannot mix data from two files. Socket reads and writes now report `EBADF` if another thread replaces the socket during the flag lookup.
- 1425d3c: Closing a loopback TCP socket with unread data now resets the peer, including when a Preview 1 guest exits or discards bytes after read shutdown. Closing a listener resets unaccepted connections even when no data arrived. A failed accept returns `NOMEM` if the guest runs out of control memory and leaves the connection queued.

  A reset reaches the peer once, even when a write encounters it before the receive queue does. A partial read or write still returns its byte count. A preview request now fails when its server resets the connection, including while the consumer holds body credit.

- 91b6b2e: Host interface 8 requires receipts from `wafflify` revision 5. Program families staged against this runtime declare `waffleHostInterface` 8 so the installer can reject families built for an earlier runtime before loading their programs.
- fb7cd04: On Linux host directory mounts, guest `read` and `pread` can now read an open log while another process appends to it. Previously, repeated appends could cause `EIO` even when the requested bytes stayed unchanged.
- 8d6abe4: `installPrograms` refuses to create or adopt a program marker on a host directory mount with `ENOTSUP`. A host file never runs a registered implementation. Execution fails with `EACCES` if its revision is bound or its resolved path or absolute lookup path is reserved. Other names can still run the host file's own bytes.
- d92f66a: `WorkerProcessClient.spawnAsync` is removed. A host-side caller that must not block, such as a command root on the page, spawns with `publishHostSpawn(client, parentPid, request, signal?)` from `@waffle-os/runtime/adapter/host`, with the same ordering and cancellation as before: the request and its descriptors are read at the call, spawns on one owner lane publish in call order, an abort before the spawn's turn settles without publishing, and an abort after it cancels the pending ticket.
- d6979b7: The filesystem gains a read-only driver for host directories on Linux, `HostDirectoryDriver`, which no runtime entry point mounts yet. Every host call names one checked component below a directory handle the driver holds, never follows a symlink, and refuses descriptors on other host mounts unless `crossMounts` allows their filesystem type. `MountType` and the driver kinds include `"host"`.
- 6cbcf26: Guests can now write to a host directory mounted with `HostDirectoryDriver` unless it was opened with `readOnly: true`. They can create, write, truncate, link, rename and remove entries, change modes and set times. The driver strips setuid and setgid from regular files.

  Concurrent lookups of a replacement share one inode number. A hard link can succeed even when the mount has used its entire descriptor budget. A no-replace rename to an absent destination returns `EINVAL` for directories, files on overlayfs and files the host refuses to hard-link. Ordinary renames still use the host's rename operation.

- b55e842: `@waffle-os/runtime/testing/interrupt-browser-runner-control` exports `openUnlessTornDown(tornDown, open)`, which opens a closeable browser resource only while teardown has not started, and closes one that finishes opening after teardown began, so a runner interrupted between launches leaves no browser or profile behind.
- 24944cf: `testing/browser-tmpdir.ts` exports `checkBrowserTmpdir`, the browser `TMPDIR` length check `BrowserRunnerLifecycle` applies, so other runners that make a browser `TMPDIR` under a root reject an over-long one with the same message and budget. It also exports `scratchTemplate`, the `mkdtemp` template for a directory that is a browser `TMPDIR` or holds one at a given layout, with `RUNNER_TMPDIR_LAYOUT` for a runner scratch root, and `scratchParent` for a fixed parent. `SUITE_TMPDIR_LAYOUT` is the deepest layout a suite makes below its scratch root, which the browser supervisor budgets for, and `checkBrowserTmpdir` and `scratchRootMaxBytes` take a layout below the checked directory.
- a74d5d9: Stopping a process no longer drops the pipe and terminal releases its filesystem lane had in flight: the stop waits for them, up to one second, and a release the lane declines goes back to the kernel when the process is revoked or its lane re-attaches. A Worker stopped past that bound is reported, and its memory is still freed once its exit is proven. A descriptor lookup that waits for another thread's lane attach is killable only: a fatal signal ends it, a job stop parks it, and any other signal stays pending, so the lookup never fails with `EINTR`.
- f37bb24: Pin both Preview 1 sysroots to `waffle-v0.4.15`. Signal bindings can use constant values for `SIG_IGN` and `SIG_ERR`, leaving table slot 1 available for a real handler. Programs linked with `waffle-process.o` can now call `__waffle_fill_stdio` to fill vacant standard streams without a filesystem preopen.
- 70e840f: Pin both Preview 1 sysroots to `waffle-v0.4.16`. Programs linked with `waffle-process.o` can use `__waffle_spawnp_with_path` to choose a child's executable search path without changing the parent's environment. Standard `posix_spawnp` still uses the caller's `PATH`.
- 1611afe: The libc installer and program builds now find the pinned wasi-sdk through `WASI_SDK_PATH` or its `bin` directory on `PATH`. A missing or incompatible SDK reports the required version and how to configure it before any sysroot download.
- a3d3ce1: The process owner now faults when the page cannot receive a worker lifetime reply, as it does for every other failed page post, instead of leaving the failure as an unhandled rejection.
- 8d2befb: On Linux, `nodeWorkers()` can mount one host directory below the guest root. Use `runtime.mounts.mount({ type: "host", at: "/work", hostPath })` to keep the default filesystem layout. The filesystem worker loads the driver on first use.
- a523afd: Local listeners can retain a received file for rectangle reads, create and pass pipe ends, and cancel bounded pipe reads and writes with an AbortSignal.
- 90cb5be: Extend the private continuation fork probe with a live Wasm rewind checkpoint hook and interrupt witness so tests can deliver asynchronous signals during active Wasm rewind and observe the resulting fatal checkpoint return and Wasm trap.
- 4e2b06d: A nonblocking TCP connect to a closed loopback port, including port zero, now returns `EINPROGRESS` and leaves `ECONNREFUSED` in `SO_ERROR`. The next connect reports the refusal or, if already consumed, `ECONNABORTED`. Until then, `listen` returns `EINVAL` without binding the socket or clearing the error. Shutdown after refusal prevents both operations from reusing the socket. A blocking refusal and a full listen backlog still allow an immediate retry.
- 510f1cb: Loopback TCP resets a peer as Linux does. A close that leaves received bytes unread, or lingers zero seconds, resets the peer in place of its FIN: the peer polls `IN | OUT | ERR | HUP` and reads `ECONNRESET` once, then end of file. If the peer's FIN had arrived, its reads end at end of file and `EPIPE` waits in `SO_ERROR` and for the next send. A connection already shut both ways ignores the reset. A write to a peer that closed cleanly succeeds and draws the reset. A closing listener, TCP or Unix, resets the connections it never accepted, which read `ECONNRESET` instead of end of file.

  Sends after a reset follow Linux too. A TCP send reports the pending error once, then fails with `EPIPE` and raises `SIGPIPE` unless `MSG_NOSIGNAL` is set; it used to keep returning `ECONNRESET` with no signal. A Unix stream send fails with `EPIPE` and leaves `ECONNRESET` for the read, where it used to return `ECONNRESET`.

- 7fb897c: A member spawned with `processKind: "thread"` now rejects `sigaction` and `signal` writes with `EINVAL`. Queries report whether the leader ignores the signal. Catchable signals directed at the member are discarded. Pthreads that share memory can still install handlers.
- 5cac2c1: File replacements and writes to standalone preview listeners now copy the submitted bytes before queueing them. Reusing a Node Buffer immediately after a call no longer changes the data delivered to the guest.
- e3bde8a: A host connection to a guest listener now ends and reports the error when its sink's `data()` receipt rejects, instead of leaving an unhandled rejection.
- 65bbda5: A runtime's service Workers now come from one place: the source in `workers`, or else the browser's default entry. On a host without a browser `Worker`, such as Node, a missing source fails with a `TypeError` that names the `workers` key to set and points at `nodeWorkers()`, instead of a `ReferenceError` from deep inside startup.
- 7e4e0f2: Node starts Preview 1 Workers from a single bundled entry so each new Worker no longer has to load the runtime module graph file by file.
- 518b0ea: On `/dev/null`, `pread` now returns zero bytes and `pwrite` reports the number of bytes discarded, including zero for an empty write. Both calls used to fail with `ESPIPE`.
- 5b1d60d: Host adapters now use one numeric filesystem context key. The guest ABI is unchanged.

  - Pass `allocateVfsIdentity({ ...options, contextKey })` for a preallocated key. Replace `lane.context` with `lane.contextKey` on `AdmittedGuestLane` and use `router.attachWorker({ ...options, contextKey })` for `AttachSocketLaneOptions`.
  - Set `SpawnRequest.cwdContext` to `{ contextKey }` for a live or staged image. Use `{ forkParentContextKey }` to select its active fork child.
  - Keep the result of `await host.getProcessContext(contextKey)` intact. Pass `{ ...ref, ownerToken }` to `reserveSocketSlot`, add `endpoints` for `installSocketFds`, or pass `{ ...ref, path }` to `bindProcessSocketPath` and `connectProcessSocketPath`. The key is a number and `contextIncarnation` remains a bigint. Resume with `{ kind: "child", contextKey }`.
  - Use the allocated number in `retiresChildContextKey` and as the optional second argument to `exitSpawned(contextKey, retiresChildContextKey)` and `host.exitProcess(contextKey, retiresChildContextKey)`. Pass the filesystem key to `setTtyTable` and `exposeProcess` too.

- e5f5e5b: The kernel's open now decides a guest open's access, by name and through `/dev/fd/N` or `/proc/self/fd/N`. A write or `O_TRUNC` open on a read-only mount fails with `EROFS` whatever the file's mode, and `O_DIRECTORY` on a regular file fails with `ENOTDIR` before access is checked. Guests run as uid 1000 and cannot change it; only an embedder that runs a caller as uid 0 gets the superuser's access, which opens a `0444` file for writing as on Linux. A plain Preview 1 `path_open` of a `0555` directory with write rights now succeeds where it failed with `EACCES`; it grants nothing, because the directory opens read-only and the kernel checks every change inside it against the directory's mode. A `FileSystem` passed to `new Wasi({ fs })` must refuse an access the caller lacks in its own open.
- 288ab39: An open with `O_RDONLY | O_TRUNC` now empties the file in a `posix_spawn` open action, as it already did through `path_open` and as `open(2)` does on Linux. That includes opens through `/dev/fd/N` and `/proc/self/fd/N`. `O_TRUNC` now always asks for write permission on the file, so a file the caller may not write fails with `EACCES` and keeps its contents.
- aab756c: Optimize `vfs/diskfs/` hot paths based on OPFS profiling: co-locate data-block CRC verification inside immutable `dataCache` entries, resolve cached `CowBTree` pages synchronously in single-traversal loops, add `scanPrefixBorrowed()` for directory and internal prefix scans, reuse the encoded root-record CRC in `commit-root.ts`, and replace per-operation allocator snapshotting with nested savepoints and O(1) `freeBlockCount`.
- c0a1c0a: OPFS volumes now share a pool of file handles across dedicated page-launched workers. Opening another volume can reclaim idle handles, and a failed close keeps its reservation until the worker exits. If you supply a `workers.fs` factory for OPFS, also supply a `workers.opfsIo` factory that returns a fresh I/O worker.
- 0a12906: Cut persistent browser storage over to OPFS-only with a crash-atomic two-slot OPFS workspace catalog (`<OPFS root>/waffle-workspace-catalog/`), idle OPFS `requestTakeover` support, and `storage: "opfs" | "memory"`, removing IndexedDB, `"auto"`, fencing, and legacy format probes.
- e08f059: `ProcessSupervisor.reserveSpawn` is removed: the supervisor now only adopts spawns its process owner admitted. `reserveAdmittedSpawn` takes the published row's pid, job, root, native-return callback, shared job identity and finalization as required arguments and no longer accepts a parent descriptor table, because the owner stages each child's descriptors itself. A start failure is always reported to the host diagnostic channel and the process's controller, never written to the child's stderr.
- 9aacda0: Every spawn now goes through the process owner. `ProcessSupervisor.spawn` and the `ProcessService.spawn` fallback are removed, and the borrowed `RuntimeSupervisor` from `runtime.processes()` no longer exposes `spawn`, `reserveSpawn` or `reserveAdmittedSpawn`: embedders start programs with `runtime.spawn` or `runtime.run`. `WorkerProcessClient.spawn` stays as the blocking wait on an owner spawn. A `ProcessABI` whose service has no `requestSpawn` and no `requestSpawn` option has no owner, and a guest's `runtime_proc.spawn` returns `-ENOSYS` before the request is read.
- 9fab594: In Firefox, a lane that reads a pipe end or a synthetic `/etc` file another lane installed no longer waits forever. The page now answers the filesystem kernel's request for the pipe's shared state or the file's offset cell by id, on the channel it already uses for kernel requests, instead of on a one-shot port it closed at once: Firefox drops a message holding a `SharedArrayBuffer` when its sender closes the port in the same task. The page keeps answering until it disposes the kernel, and a request still waiting then fails `EIO`.
- cf2f8d6: Pin `waffle-computer/wasi-libc` `waffle-v0.4.20` for `SCM_RIGHTS` descriptor passing, `SO_PEERCRED`, `memfd_create`, file seals, `shm_open`/`shm_unlink`, and writable `MAP_SHARED` hooks.
- 0b055c5: Pin `waffle-computer/wasi-libc` `waffle-v0.4.21` with `msync`, `madvise`, `posix_madvise`, `mlock`, and `munlock` in `libwasi-emulated-mman.a`.
- 82d9504: Operation diagnostics now report a pipe wait as cancelled when a fatal signal ends the process between a wake and the next readiness check. Previously, the same signal could appear as a poll failure depending on when it arrived.
- dd8015c: Prevent duplicate pipe bytes when a host registers two readers while a writer is already open and the relay starts delivering data.
- 0e81eb0: Keep queued pipe bytes readable if a Worker stops while switching a pipe to relay delivery.
- 5a830d5: `poll_oneoff` takes an `FD_STATE` subscription (tag 3), which watches a descriptor with no direction, as Linux's `poll` watches a `pollfd` whose events are 0. It fires only on `ERR`, `HUP` or `NVAL`, so a muted socket with unread bytes does not wake it.
- 0558707: Pins wasi-libc `waffle-v0.4.13`. `poll_oneoff` marks each fd event with a poll state, and that libc's `poll` and `select` read it, so pipes, FIFOs and pseudoterminals report the revents Linux reports:

  - a pty master whose slave closed reports `POLLHUP`, with `POLLIN` while data remains, and stays writable;
  - a slave whose master closed reports `POLLERR | POLLHUP`;
  - a pipe or FIFO writer with no reader reports `POLLERR`, with `POLLOUT` while the buffer has room;
  - a pty master is writable before its slave opens.

  A Preview 1 host socket that received the peer's FIN is no longer hung up while it can still send, as with Linux's `tcp_poll`. Guests linked against an older sysroot keep the Preview 1 mapping, so rebuild them against `waffle-v0.4.13`.

- 8755972: `fd_pread` and `fd_pwrite` now check offsets in Linux's order. A negative offset returns `EINVAL` before the descriptor's kind decides, after the descriptor (`EBADF`) and rights (`ENOTCAPABLE`) checks. A `u64` offset of 2^63 or more counts as negative. Before, the kind could answer first: a synthetic `/etc` file's `pwrite` returned `EACCES`, a stream holding the seek right `ESPIPE`, and a directory `EISDIR`.

  A regular file's offset above 2^53−1, the largest the runtime holds, now reads as past the end of the file: `pread` returns 0 bytes. `pwrite` there returns `EFBIG`. Before, the offset was rounded to the nearest JavaScript number and passed on to the filesystem.

- 91b6b2e: `stageProgram` takes an optional `prepare` step that runs on the stripped program and is recorded as the derivation's last operation, and `validateProgramDerivation` takes the same step to check it. A program definition's `prepared` receipt is copied and frozen when the program is registered, so later changes to the caller's object do not reach the loader; a receipt that is not plain data is a `TypeError` at registration.
- d423bb6: A program can now be prepared at build time. `wafflify process --receipt` instruments the program and writes a receipt; register the bytes together with that receipt as `prepared` on a source `ProgramDefinition` or a `PackageProgram`. The loader checks the bytes and their profile against the receipt and compiles them without the load-time interrupt rewrite. A mismatched or malformed receipt, or one from another tool revision, fails with `ENOEXEC`. Symbol sidecars now bind through the module's function map, the same way for prepared and rewritten modules. `AdmittedModuleDiagnostics` replaces `originalImports`, `originalDefinitions` and `addedImports` with that map, `functions`.
- 3ea6456: Pass trusted build receipts in `createRuntime({ preparedReceipts })` to run matching prepared Wasm files directly from the filesystem, including copies and links.
- 61f11f4: `/proc/<pid>/stat` reports the controlling terminal's device number and foreground process group.
- 24f97df: `/proc` reports estimated active time per process and CPU, time spent by reaped children, idle time and load averages. Waffle uses wall time outside synchronous waits. Separate system time is unavailable and reads as zero.
- b315be3: A child that exits after `fork()` without calling `exec` now keeps its own start time, name and credentials in `/proc` until it is reaped.
- 3e6429e: A fork child can now call `getcwd()`, open relative paths and follow `..` from its own `/proc/self/task/<tid>` directory before exec.
- 5d215bd: Report the host's available CPU count in `/proc/cpuinfo` and `/proc/stat`. Commands linked with the Waffle libc profile now read the same CPU count and kernel release as procfs through `sysconf` and `uname`.

  Pin both Waffle libc sysroots to `waffle-v0.4.14`. Polling a descriptor without read or write interest now reports hangups and errors. Empty `writev` calls on writable sockets return zero without raising `SIGPIPE`.

- c24d5bb: A running child can open `/proc/self/stat` and its other process files immediately after `fork()`, before it calls `exec` or exits.
- 5ad9044: `/proc/<pid>/stat` and `statm` now report the size of a running Wasm program's linear memory and use it to estimate resident pages.
- 94e9989: `/proc/<pid>/stat` and `status` now count live threads. Each thread, including the leader, has a `task/<tid>/` directory with `stat`, `status` and `comm`.
- 9c3e621: An unreaped child keeps its controlling terminal in `/proc/<pid>/stat` until the session detaches or hangs up. Reusing the terminal does not reattach the child.
- ab4d523: `ProcessController` (from `@waffle-os/runtime/adapter/host`) no longer has the optional `exited(event)` notification, and the broker no longer calls it on a controller that still defines one. Observe exits through `supervisor.onChildExit`, `waitForExit`, or the parent's wait.
- 27e59f3: The size of `/proc/<pid>/fd` now counts open descriptors. A held descriptor directory reports size zero after exit, then `fstat` fails with `ENOENT` after reap.
- 54043f9: The Node source-graph check now also counts `import { type X } from "./x.js"`, which Node's type stripping keeps as a load.
- 64e3df2: On bounded runtimes, `/proc/meminfo` now subtracts live page reservations when reporting `MemFree` and `MemAvailable`. Unbounded runtimes still report 4 GiB for both fields.
- d63b8cb: Report Linux descriptor link modes and sizes in `/proc`, and report size zero for `exe`. A zombie keeps an empty `fd` directory until reap. Reading a held link after reap now fails with `EACCES`.
- f317c9f: A held `/proc/<pid>/fd/N` link now reports size 64 even after the descriptor closes. Open links and files keep their uid and gid after the process is reaped.
- 0fffa88: `/proc/<pid>` names a process's program from the moment its pid is visible: `status` reports the requested executable's basename (15 bytes, as Linux `comm`), `cmdline` holds argv cut at 4,096 bytes, and `exe` appears once the program resolves and links to the file it was read from. A newline or backslash in the name prints escaped in `status`, as Linux does. An embedder names the program it runs as a root with `adoptRuntimeRoot(transport, { program })`, and that root's fork children show it. Every adopted root has a filesystem context from adoption.
- e113bc5: `/proc/<pid>` now has `stat`, `statm` and `comm` in Linux's layouts, the per-process files procps and toybox `ps`, `pgrep` and `top` read. `stat` reports a start time the filesystem kernel stamps from its own clock when a process starts; `exec` keeps it. Fields with no source yet, such as CPU times and memory sizes, are 0.
- a59d36f: Positioned reads of generated files such as `/proc/self/status` now return their contents even when the reported size is zero.
- eaf3d25: An open `/proc/<pid>` file still answers `fstat` after exit. The pid directory reports root ownership after reap. `SEEK_END` on `cmdline` returns zero and a new read fails with `ESRCH`.
- cb2ce0d: `/proc` reads the process owner's rows. `status` reports the process state (`R`, `S`, `T` or `Z`), its
  thread group, parent, ids, process group and session, and adopted roots are listed. A zombie keeps
  only `status` until its parent reaps it, a reaped pid's open files answer `ESRCH`, and each read
  renders from one consistent capture of the row. A spawned child shows its parent's name and ids
  until the page attaches it, as a Linux child does between `clone` and `execve`, and a fork child
  that exits without exec does the same as a zombie. A new root is listed once its context is bound.
- f21233e: An open `/proc` file keeps one render, like Linux's `seq_file`: a read at offset 0 renders the
  whole file and later reads of that open file serve the same bytes, so a reader that takes a file a
  byte at a time sees one state of the process. Unlike Linux, a seek or `pread` to any other offset
  serves the kept render instead of rendering again. Duplicated and inherited descriptors share the
  render.
- ccb12f1: A `/proc/<pid>` file reports size 0, as on Linux, so its size can no longer disagree with the render an open file holds. `lseek` with `SEEK_END` fails with `EINVAL` on `status`, as Linux's `seq_file` does, and seeks from 0 on `cmdline`. Whole-file reads of `/proc` files, including the page's `readFile`, read the whole render; other files read as before.
- 2498666: `/proc/meminfo` now reports the memory budget declared when its reservation handle opened, even if another handle opens on the same page before the filesystem starts. An unbounded handle still reports 4 GiB.
- 6380e16: `/proc` now has the machine-wide files `uptime`, `loadavg`, `stat`, `meminfo` and `cpuinfo`, and `sys/kernel/pid_max` and `sys/kernel/osrelease`, in Linux's layouts. Uptime, `btime` and process start times come from one kernel clock, and `meminfo` reports the page's declared shared-memory budget.
- 1f0b190: Read a thread's files at `/proc/<tid>` or `/proc/<pid>/task/<tid>`. Writing `comm` changes only that thread's name. Each new shared thread inherits the name of the thread that created it.
- 116380b: `/proc/<pid>/stat` and `status` now show `S` when the leader sleeps in a synchronous wait.
  Each `task/<tid>` directory reports its own thread's state.
- 3bcbcd8: A process can rename itself by writing up to 15 bytes of its name to `/proc/self/comm` or its own `/proc/<pid>/comm`. A write to another process's name fails with `EINVAL`.
- 950c657: A pty slave whose master has closed is hung up as on Linux: its unread input is discarded, every later read returns 0, and writes and ioctls fail `EIO` (`TIOCSPGRP` fails `ENOTTY`). A read already parked when the master closes still returns the bytes it gathered, or `EIO` with none.
- 9da78fc: Enable `fork()` for single-threaded Preview 1 commands installed with Wafflify's continuation receipt. The parent receives the child PID and the child resumes with zero. Threaded commands, memory groups and graphics launches still return `ENOSYS`.
- 08ab0aa: `runtime.filesystem.stat` reports `dev`, the filesystem that holds the node. Each mount has its own, so two paths name one node only when both `dev` and `ino` match; the mount roots all have inode 1.
- dbb2014: Guests can call `runtime_proc.thread_id()` to find their own entry under `/proc/<pid>/task`, including from a Wasm start section. The ID returned by `wasi.thread-spawn` stays local to the program image.
- a4b7786: A child whose controller `quiesce()` throws synchronously now fails broker disposal with that error once, instead of aborting the quiesce loop and leaving other fences rejected unobserved.
- 0d94128: The shared C link flags now prevent Clang from running an extra copy of `wasm-opt` from `PATH` before Waffle verifies the linked program. The explicit optimization step still uses the pinned binary.
- a440212: Closing a raw preview connection now sends queued bytes in order before EOF, even when the server has to read more data before the last write can finish. Disposing the client still interrupts a blocked write.
- dd4879c: Threaded programs can resume a directory listing when the directory uses a descriptor number that another thread closed. Previously, `fd_readdir` could return `EINVAL` on the second page.
- 6a1c6e8: `readdir` now reports a Unix socket's entry as `DT_SOCK` and a FIFO's as `DT_FIFO`. Before, both came through `fd_readdir` as Preview 1's `SOCKET_STREAM`, whose value wasi-libc's `DT_FIFO` shares, so a socket listed as a FIFO. `fd_readdir` now lists a FIFO as `UNKNOWN`, as its filestat already does, and the pinned wasi-libc `waffle-v0.4.12` maps the socket filetypes to `DT_SOCK` and stats an entry of unknown type, which the libc profile's extended filestat names as a FIFO. A guest linked against an older sysroot lists a FIFO as `DT_UNKNOWN`, so rebuild it against `waffle-v0.4.12`.
- bc9f2ff: `VfsEngine.mount` returns `EBUSY` if the engine has started releasing the supplied driver. Mount a fresh driver to use the same path again.
- 3ae516d: Firefox can now finish terminating a thread Worker when its process exits while the thread is starting.
- 870cd3b: After the last writer closes and readers drain a shared pipe, reads now return EOF and poll reports a hangup without waiting for the page to run the relay again.
- f86d058: The Node WASI descriptor overlay is removed. `@waffle-os/runtime/adapter/node` no longer exports `installNodeWasiDescriptors`, `nodeWasiDescriptor`, `NodeWasiImports` or `NodeWasiGuard`. A Node embedder runs programs through `createRuntime({ workers: nodeWorkers() })`, which uses the same filesystem kernel and process owner as the browser.
- a2b0b64: README and hosting guide links point at `waffle-computer/kernel`, and the relay image is documented as `ghcr.io/waffle-computer/waffle-relay`.
- 24fe206: Reading a file's captured revision can now fail with `ESTALE` when the filesystem cannot keep the captured bytes after the file changes. Every reader of revisions handles that case:

  - Exec looks the program up and captures it once more, and fails the spawn with `ESTALE` if the second read is stale too.
  - Rooted `readFile` captures once more.
  - A conditional write whose expected content reads stale fails with `EAGAIN`, as for any mismatch.
  - Archive export fails with `ESTALE`.
  - `matchFileContent`, which `installPrograms` uses to adopt files, treats expected bytes that read stale as no match.
  - `RevisionReader.read` returns `ESTALE`, and its documentation says so.
  - A guest `read` or `pread` never fails `ESTALE`, as a local read never does. Before it has delivered a byte, it captures the file once more; after, it returns a short read. A second stale read in a row before any byte fails with `EIO`.
  - A guest's fused `readFile` reads its first chunk before it sends anything. If that open or read fails `ESTALE` (a stale revision, or a fallback snapshot of a file that changed while it was taken), the file is opened once more, and a second failure in a row is `EIO`. A stale read after the first frame fails the whole read with `EIO`, never returning part of the file.

  Concurrent execs of one revision whose version does not prove its bytes now share one read and one load reservation, as reusable revisions already did; the result still never enters the revision index.

- f67ba16: Shared network hosts now reserve one 12-byte reply cell at startup. Repeated writes and readiness checks no longer exhaust a guest's control grant. A loopback TCP accept can succeed with just four bytes left for the connection's read count.
- 3602837: After a clean loopback TCP close, the network ring accepts the first nonempty write and reports `EPIPE` on the next write. A peer that only shut down its writes can still receive data. Cancelling a preview request, rejecting a receipt or disposing the client now resets both ring and kernel TCP servers. A partial write returns its accepted byte count before the next call reports the reset.
- 3f42447: A DNS lookup error that carries no message now reports "Lookup failed" instead of "[object Object]", and a prepared-program receipt with a non-string fork profile names its type in the refusal.

  A Unix socket bind or connect reply from the filesystem Worker is now validated: an errno of zero, a negative or fractional errno, or a non-integer inode fails the call instead of reporting success.

- bfaebd4: `scripts/build-wasi-libc.sh` keeps its scratch under `${TMPDIR:-/tmp}` when `WASI_LIBC_SCRATCH_ROOT` is unset, in place of a fixed machine path. The page-runner hosts take their default root from `defaultScratchRoot`, as `BrowserRunnerLifecycle` does: `STORAGE_SCRATCH_ROOT`, else the system temp directory when it is short enough for a browser `TMPDIR`, else `/tmp`, which on macOS replaces the former `~/tmp`.
- 6dd655a: When a process exits while a thread is still loading, the browser now has time to identify the thread's Worker before stopping it. This lets the runtime retire shared memory after the Worker exits.
- 80320ea: Add non-threaded shared-memory `wasm32-wasip1` admission and `SharedGuestBacking` mapper/exec retirement, `runtime_fs` `memfd_create`/seals/`mmap_shared_{attach,detach}` with `/dev/shm` tmpfs, and generic file-scoped `readRects` on `RuntimeFilesystem` and a private VFS port.
- acaa09e: Fix a race where `sigpending()` could miss a blocked `SIGCHLD` immediately after `waitid()` reported a child's exit.
- 4ebe664: Closing a socket now changes its peer before any later socket call sees the peer. A `send` right after `close()` of the other end of a `socketpair` could succeed instead of failing with `EPIPE`, and a nonblocking `recv` could fail with `EAGAIN` instead of reading end of file. This happened when the close's notice reached the socket router after the next call did. The kernel numbers each socket close and publishes the number in shared memory before `close()` returns. The router holds a call until it has applied every close published before the call arrived.
- ee38a1d: Sockets report the poll state Linux's `tcp_poll`, `unix_poll` and `datagram_poll` report. Each event carries the socket's whole state, so a write subscription sees `IN` and `HUP` too:

  - a TCP socket that shut only its writes stays writable and is not hung up, and a Unix stream socket stays writable only while its send buffer has room;
  - `SHUT_RD` followed by `SHUT_WR` hangs up without the peer's FIN;
  - a reset or a pending error reports `IN | OUT | ERR | HUP`, and `IN | OUT | HUP` once `SO_ERROR` is read;
  - a fresh or unconnected socket, neither connecting nor listening, reports `OUT | HUP`, and `IN | OUT | HUP` after a refused connect;
  - a Unix stream socket whose peer closed reports `IN | OUT | HUP`, and `IN | OUT | ERR | HUP` with `ECONNRESET` pending when the peer closed with bytes unread;
  - a datagram socket with a pending error reports `OUT | ERR`, not `IN`.

- 158b749: `posix_spawn` now closes the child’s target descriptor before resolving an `addopen` path. Opening `/dev/fd/9` into descriptor 9 fails with `ENOENT`. Opening a surviving duplicate still works, and the parent keeps its descriptors.
- a078bf0: A `posix_spawn` open action now answers as `open(2)` and `path_open` do. `O_CREAT` on `/dev/stdout`, `/dev/fd/N` or `/proc/self/fd/N` opens the descriptor's file instead of failing with `EINVAL`, so a child's `> /dev/stderr` redirection works. `O_EXCL` on such a name gives `EEXIST`. `O_CREAT` of a name ending in `/` gives `EISDIR`. A directory reached through a descriptor name gives `EISDIR` when opened for writing (it gave `EACCES`) or with `O_CREAT` (it gave `EINVAL`); `O_TRUNC` already gave `EISDIR`.

  `path_open` now gives `EISDIR` instead of `EACCES` for an `O_TRUNC` open of a directory the caller may not read or write, as Linux's `may_open` does.

- 5431a12: A `posix_spawn_file_actions_addopen` action can now open a FIFO. Another process can spawn and open the other end while the first spawn waits. A nonblocking writer with no reader gets `ENXIO`.
- 3a35e39: `runtime.spawn()`'s `result` no longer becomes an unhandled rejection when the runtime is disposed under a command whose result the caller never reads. A caller that awaits `result` still sees the rejection, as it does for a stream's `closed` promise.
- 92529aa: A `posix_spawn` whose file actions do not fit the kernel's request payload now fails with `E2BIG` instead of `EIO`, and stages no child.
- 3072e93: When a host spawns a child with explicit descriptor bindings, an open action now closes its staged kernel target before path lookup. A different slot mapped to the same guest number stays available for later actions.
- 10a7b05: When Waffle discards a staged process, it waits for the process's inherited pipe references to be released before reporting that cleanup is complete.
- 2dcbeec: `stat` and `fstat` of a devfs device such as `/dev/null`, `/dev/zero` or `/dev/urandom`, and its entry in a `/dev` listing, now report a character device (`S_IFCHR`, `DT_CHR`), as on Linux, instead of a regular file.
- 49b4807: `stat` of `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/N` or `/proc/self/fd/N` now reports the open descriptor's file, as `fstat` of that descriptor does, instead of failing with `ENOENT`. Programs that stat these names, such as `stat /dev/fd/3`, now see the file. A stat without the follow flag (`lstat`) still does not reach the descriptor. A closed descriptor still gives `ENOENT`.
- b9caa37: Report `POLLERR` when a pipe bound to guest stdio loses its last reader. A writer with buffer space still reports `POLLOUT`.
- 080587e: A job stop now completes while a new thread waits for its filesystem connection. If that connection is replaced during startup, the spawn fails without running the thread or ending its process.
- 7108506: Guests can call `runtime_proc.thread_id_of(local)` to find another thread of their own program under `/proc/<pid>/task`. It takes the local ID from `wasi.thread-spawn`, or `1` for the main thread, and returns that thread's public task ID. A missing or retired thread returns `-ESRCH`, an out-of-range ID `-EINVAL`, and a borrowed fork child `-ENOSYS`. Programs that do not import it are unaffected. The interrupt rewriter revision is now 39 in both the TypeScript loader and `wafflify`.
- 3654ac4: Disposing a runtime immediately after a threaded command exits now gives pending Worker exit reports time to arrive before finalizing shared memory charges. A missing or failed exit report still keeps the backing charged.
- ad7e229: A `WorkerProcessClient` with a `processOwner` now names its `signalClaim` (`SignalClaim` from `@waffle-os/runtime/adapter/worker`), and a background thread's terminal read fails with `EIO` while its write goes through, as on Linux.
- 95743f0: Give each shared-memory thread its own signal mask. A new thread starts with the mask of the thread that created it, and `pthread_sigmask` changes only that thread's mask. A process spawned from the thread takes the thread's mask unless the spawn names one. The main thread's mask still decides which signals the process takes. Threads of an own-memory member keep the member's fixed mask.
- 91891df: A pthread's `fd_seek`, `fd_tell`, `fd_pread` and `fd_pwrite` on a synthetic `/etc` file now behave as on the main thread, through the one offset the two share: seeks and tells return the offset, `pread` reads at the given offset without moving it, and `pwrite` fails with `EACCES`. Before, a thread got `ENOTSUP` for seek and tell and `ESPIPE` for `pread` and `pwrite`, so `lseek`, `rewind` and `pread` on `/etc/hosts` failed in a pthread.
- e9679a7: A pthread's `fd_filestat_get` and `fd_fdstat_get` of a synthetic `/etc` file now report what the main thread reports: a read-only regular file with the file's inode and its text's size. Before, a thread reported a character device of size 0.
- d818aa4: Wake a threaded program's main image for handled signals while it waits in `pthread_join` or another supervised memory wait. A sibling's process-directed `kill` also wakes the main image in `sigsuspend`.
- 4efd6ee: After a Preview 1 program starts its first secondary thread, Waffle can keep one unused Worker ready for its next thread while thread capacity remains. It also acquires the Web Locks exit lock before queuing lifetime anchors so early-terminated Workers prove exit promptly without waiting for the 2 s backstop recheck.
- 6e532eb: The program build tools can link and verify `wasm32-wasip1-threads` commands. They check the shared memory limit, thread entry point and spawn import. The default target remains `wasm32-wasip1`.
- 99aa655: A WASI thread can now call `exec` to replace its process. The new program keeps the PID, starts with one main thread and inherits the descriptors and filesystem changes its siblings committed before stopping, including a terminal, `/dev/null` or synthetic `/etc` file one opened while the executable resolved.
- c0dfda8: Pass `threadMaximumPages` to `verifyWasiGuest` or `stageProgram` to require an exact shared memory maximum for a threaded command. The default and upper limit remain 4,096 Wasm pages.
- 4c4fc5e: Threaded Preview 1 programs (`wasi-threads`) now run on the default launcher. `runtime.spawn` and `runtime.run` start them like any other program; each thread the program spawns with `thread-spawn` is its own Worker image of the process, mapping the process's one shared memory. The separate thread route and its `thread/` entry points are removed, and a launcher no longer refuses threaded modules with `ExecutableFormatError`. A thread whose image cannot be built or started gets `EAGAIN`. Operation diagnostics rows carry the image's `tid`, and a thread still running when its process exits is recorded as departed. A thread's raise of a stop signal or `SIGCONT` acts on the whole process, and a handler for it runs on the main thread.
- 0ad98a6: A carriage return kept as data in a canonical PTY line now echoes as ^M with control echo enabled. Visual erase clears both displayed columns, or none when control echo is off. Carriage returns translated to line endings still end the record.
- 2db2fd2: Canonical PTY input now honors the configured `VERASE` byte. With the default DEL setting, Ctrl-H reaches the guest as input. Setting `VERASE` to zero disables erase.
- cd3ce04: PTYs now echo DEL as `^?` with control echo enabled. Canonical erase clears both columns of a displayed control character. With visual erase disabled, the terminal echoes the erase key instead.
- 10775f2: PTYs with software flow control enabled now pause output on Ctrl-S and resume it on Ctrl-Q. Previously readable output stays available, and waiting writers resume when they have room.
- ea7edc6: Canonical PTYs now echo the configured line-kill key when echo is enabled and the line contains input. With the default settings, Ctrl-U displays `^U` followed by a line break.
- 0600d79: Canonical PTYs now honor the configured literal-next key (Ctrl-V by default) when extended input processing is enabled. Quoting a newline keeps it inside the current record, even when the key and newline arrive in separate writes.
- d883d26: In noncanonical mode with control echo enabled, a PTY now displays a literal line feed as ^J and a carriage return as ^M. A carriage return translated to a line feed still echoes as a line break. The guest receives the same input bytes.
- 6e12fb6: When a terminal signal flushes input, it now also discards pending echo. Output already available to the master stays readable.
- f90d36c: In canonical PTY mode, Ctrl-R now redraws the current input line when echo and extended editing are enabled. The reprint key stays out of the program's input.
- 228d92e: PTYs no longer add a newline after echoing an interrupt, quit or suspend key. With control echo enabled, DEL assigned to one of these signals displays as ^?.
- b61995f: Erasing a tab in canonical PTY input now moves back to the column before the tab. It accounts for the prompt, earlier tabs, UTF-8 input and displayed control characters.
- 56aba9a: In canonical mode, a terminal with `IUTF8` enabled now erases the whole UTF-8 character when you press the erase key. With `IUTF8` disabled, erase still removes one byte.
- 2e9fe50: With canonical mode and extended input enabled, PTYs now honor the word erase key (Ctrl-W by default). It removes trailing separators and the preceding word from the line being edited.
- 6e1916b: A send or write on a TCP socket that never connected, including a bound or listening one, fails with `EPIPE` and raises `SIGPIPE` unless `MSG_NOSIGNAL` is set, as on Linux. A pending error, such as a reset's `ECONNRESET`, is still reported first. It used to fail with `ENOTCONN`, which Unix stream sockets still report.
- 80fd803: Add `AF_UNIX` `SCM_RIGHTS` descriptor passing (`runtime_net.sendmsg`/`recvmsg`), connect-time `SO_PEERCRED`, and a directory-scoped local listener on `RuntimeNetwork`.
- 5371a05: When a host Unix stream closes with unread data, its peer now reads any queued bytes, gets `ECONNRESET` once, then reaches EOF. A write after close still fails with `EPIPE` and leaves the reset for the next read. This applies to both pathname and abstract sockets.

  After a Unix peer shuts down reading, writes to it fail with `EPIPE`. Only data sent before that shutdown can cause a reset.

- 9d8814a: `VfsEngine.unmount` releases the unmounted driver after it leaves the engine's mutation queue, so a driver whose release waits on a slow or stuck call no longer holds back writes, mounts and other mutations on every other filesystem. The mount still leaves the namespace inside the queue, and `unmount` still settles only once its driver is released.
- 85fd813: Build C++20 commands with the packaged CMake toolchain for both Preview 1 targets. Workers now report uncaught WebAssembly exceptions by name.
- 3c14ca3: Prepared programs now load only with a receipt from `wafflify` revision 5. An earlier receipt fails with `ENOEXEC`. Rebuild the program with this revision of `wafflify process --receipt`.

  - Small fork-path functions get a compact capture form, which V8 can inline. Split, outlined and compact bodies are sized with exactly what interrupt instrumentation adds to them. Compact bodies always meet their limit. Split and outlined bodies meet theirs unless the outliner can't cut them, and `functionsOverTarget` counts those.
  - Flat bodies whose frames hold hundreds of values are cut under the outline limit by grouping the regions whose call stubs would otherwise fill it.
  - When no outline meets the requested limit, Wafflify favors fewer bodies over JavaScriptCore's optimizing cutoff. Ties favor fewer total body bytes, then a smaller largest body.
  - Each region accounts for the values it returns on every distinct exit and on fallthrough. If a smaller custom target leaves no viable cut and a body still violates the optimizing cutoff, Wafflify can use one remaining attempt at the default outline budget. It still reports misses against the requested target.

- b6ea2ed: Use `loadWafflifyPreparation()` from `@waffle-os/runtime/tooling` to stage and verify prepared programs with receipts in Bun or Node.
- c4080d2: Ship a verified Wasm build of Wafflify for opt-in program preparation. Prepared programs skip the download.
- 6250ae1: A long-running threaded program no longer traps after about 2^31 `memory.atomic.wait` calls.
- 9110f8a: Pass `--cpp` to `build-wasi-libc.sh` to install libc++ alongside Waffle libc for either Preview 1 target. The build helpers now support C++ with or without exceptions. Waffle libc `waffle-v0.4.19` also opens directory streams close-on-exec.
- e7d0f94: The shared libc sysroot now downloads from `waffle-computer/wasi-libc`, where the repository moved. The pinned tag and sysroot hashes are unchanged.
- e57c1b7: A process Worker no longer loads the filesystem kernel's descriptor tables. The close-on-exec flag it reads moved into its own module, so the Worker's static graph from the generated entry points drops ten kernel modules (88 KB) and each process starts with about 8% fewer instructions spent importing it.
- ea235bb: On a host without a browser `Worker`, a `workers` entry given as a URL now fails with a `TypeError` that asks for a Worker factory, instead of a `ReferenceError`. A missing GPU source says the GPU service is browser-only, since `nodeWorkers()` has no GPU entry. A bundler that leaves `new Worker(new URL(...))` as written now sees every default service entry relative to `browser/worker/source.ts`; when bundling that way, pass every `workers` source explicitly.

## 0.0.179

### Patch Changes

- Filesystem contexts and task ids no longer stand in for each other. `exec_access` with an empty cwd resolves against the caller's filesystem context, a blocked `flock` waiter is cancelled only by its own owner's exit, and a public file handle locks as its own POSIX owner instead of sharing ownership with the task whose pid equals its context key; `F_GETLK` reports pid 0 for such a handle. `WorkerProcessBroker` takes a `filesystemContextKey(transport)` option for the first of these, and without it a relative `exec_access` with an empty cwd answers `ENOTSUP`. `FilesystemIdentity.pid`, which held the filesystem context key and never a process id, is renamed `contextKey`.
- An `open` with `O_CREAT` of a name ending in `/` fails with `EISDIR`, as on Linux, instead of `ENOTDIR`, `ENOENT` or opening the file behind a link. `symlink` and `link` onto a missing name ending in `/` fail with `ENOENT` instead of `ENOTDIR`. `link` looks its source up before its new name, as Linux does, so a missing source fails with `ENOENT` whatever the new name is.
- Programs can create POSIX FIFOs. The pinned wasi-libc is now `waffle-v0.4.9`, which sends `mkfifo` and `mknod(S_IFIFO)` to the new `runtime_fs.path_mkfifo(dirfd, path_ptr, path_len, mode) -> errno` import; a program that never calls `mkfifo` imports what it did before. A FIFO can be created, statted, listed, chmodded and unlinked, and gets `mode & 0777 & ~umask`. It stats as filetype 0 with the new extended-stat flag bit 3, lists as `DT_FIFO`, and the public `FileStat` and resolve kind is `"fifo"`. Opening a FIFO fails with `ENOTSUP` until FIFO open is implemented. Truncating a FIFO, socket or device by name fails with `EINVAL`, and `O_TRUNC` truncates only regular files. `mkdir`, `mkfifo`, `symlink` and the new name of `link` answer `EEXIST` for an existing entry named with a trailing slash, and an AF_UNIX `bind` to a path with a trailing slash fails with `ENOENT` instead of `ENOTDIR`, as on Linux.
- An open of `/dev/stdout`, `/dev/stderr`, `/dev/fd/N` or `/proc/self/fd/N` with `O_CREAT` opens the descriptor's file without creating anything, as on Linux, instead of failing with `EINVAL`, so a shell's `echo x > /dev/stderr` runs. `O_CREAT | O_EXCL` on these names returns `EEXIST`, and `O_TRUNC` empties a regular file behind the name and leaves a terminal, pipe or other stream alone. `O_CREAT | O_DIRECTORY` fails with `EINVAL` on every name before any lookup, as on Linux 6.4 and later, instead of opening an existing directory.
- An `open` with `O_TRUNC` that fails after opening the file, whether by name, as a reopen of a descriptor or in a staged namespace, keeps the calling process's POSIX record locks on the file, as on Linux, instead of releasing them all.
- A pipe a guest creates in a Worker is relayed to another of its process's lanes once the page has the pipe's attachment notice, even when the kernel asks for it first, so the first transfer through it no longer fails with `ENOTSUP` and an end closed in that window no longer reports its release as a fault. A pipe attached under one filesystem root is no longer served to a lane of another root.
- A process's other threads can read, seek and tell a synthetic `/etc` file that one thread opened, sharing its offset, and can write the runtime terminal one thread opened. The default launcher's fd 0 is now the runtime terminal stream, so another thread reads it as end of file, and writes to fd 0 behave like writes to fd 1: a blocking write returns the count accepted, a nonblocking one returns the accepted prefix or `EAGAIN`, and `POLLOUT` follows the writer's credit. A stream that only its own Worker can serve, such as an embedder's `WorkerExecutor.stdio`, still fails with `ENOTSUP` from another thread. As for a relayed pipe end, an exec or spawn that would carry a relayed synthetic file or terminal into the new program is refused with `ENOTSUP`.
- The browsers that `@waffle-os/runtime/testing/storage-runner` and `@waffle-os/runtime/testing/page-runner/playwright` launch get a session bus address that fails at once, so a busy desktop service can no longer stall a headless Firefox or WebKit launch for D-Bus's 25-second timeout.
- The pinned wasi-libc is now `waffle-v0.4.10`. `truncate` goes to the host by path through the new `runtime_fs.path_truncate(fd, path_ptr, path_len, size) -> errno` import, which follows a final symlink and answers as Linux's `truncate(2)` does: `EISDIR` for a directory, `EINVAL` for another non-regular file, then write permission, then `EFBIG` for a size the filesystem cannot hold. It keeps the caller's record locks on the file. `/dev/fd/N` and `/proc/self/fd/N` set the size of descriptor N's file, checked against the inode's permission, with no descriptor taken; a synthetic `/etc` file gives `EACCES`. `path_open_mode` accepts a write-intent bit (32) beside `O_NOCTTY` (16), and an existing directory opened for writing fails with `EISDIR`. An existing directory opened with `O_CREAT` and without `O_DIRECTORY` fails with `EISDIR`, or `EEXIST` with `O_EXCL`, instead of opening; both rules also apply when the directory is named as `/dev/fd/N`. Plain `path_open` still answers `EINVAL` for either private bit. A `FileSystem` implementation must now provide `truncateInode(handle, size)`, which sets the size of the regular file behind an open handle as `truncate(2)` of its `/proc/self/fd/N` name does, without opening a descriptor.

## 0.0.178

### Patch Changes

- Every stream a kernel-attached descriptor table binds (pipe ends, terminals, devices and default stdio) now has a kernel slot with its exact WASI grant, and a guest descriptor has the same number in every lane of a process and in the kernel. A lane meeting a descriptor that a sibling lane opened adopts it on first use, exec and spawn carry every descriptor the process holds, and a pipe end created in one Worker can be read, written and finally released from another Worker of the same process.
- Outbound network authority belongs to the process. `WorkerLaunchOptions.networkConnect` is replaced by `networkEgress: NetworkEgress`, shaped `{ connect?, datagram?, resolve? }` and exported from `@waffle-os/runtime/network` and `adapter/net`. Exec keeps the record, and a spawned or forked child gets the record of the image that spawned it. A socket's grant check and the page socket router no longer fail with `EBADF` while another thread republishes the descriptor's slot, for example to change `O_NONBLOCK`.
- The filesystem kernel no longer hands out process ids of its own. `F_GETLK`, `/proc` and `/proc/self` now report the pids the process owner assigns: `F_GETLK` reports the holding process's pid (0 for a context that runs for no process, such as an embedder identity, and -1 for OFD locks), `/proc` lists the live processes' pids with their parent as `PPid`, and `/proc/self` is `ENOENT` for a context that runs for no process. A record lock now belongs to the process and survives its exec on every exec route.
- `getitimer` and `timer_gettime` report 1 µs (or 1 ns) for an expired timer whose signal is not yet pending, as Linux does, instead of zero. A `FileSystem.resolve()` result whose `trailingSlash` is not exactly `true` or `false` is refused with `EINVAL`, and the unused `terminalDot` field is gone from the contract. `OperationImage` rows in `OperationDiagnostics` no longer have an `fsResolve` summary, which nothing had written since the filesystem kernel cutover; a row's `pipeReadWait` summary now reports only the `waiting` phase, the `signal-pending` and `process-stop` cancellations and the `poll-error` failure. The filesystem charges the shared buffers it creates for process identities to the page's shared-memory ledger, and admission no longer reserves 64 MiB of request-arena headroom.
- Programs resolve names the way they do on Linux. A kernel DNS forwarder at 127.0.0.1:53 passes each query to the asking process's `resolve` egress, and `/etc/hosts`, `/etc/resolv.conf` and `/etc/services` are served from one synthetic table unless the root holds a physical file at that path. `RuntimeNetwork.lookup` and the ring helper's `lookupStart` use the same order (IP literals, `/etc/hosts`, then DNS over the caller's egress), are asynchronous, accept a `signal`, and fail with `EAI_AGAIN` when the egress has no `resolve`. The kernel remembers which names a process's DNS answers gave each address, and numeric TCP connects and external UDP datagrams pass those names to the egress, so a relay can admit a peer by its granted name. The pinned wasi-libc is now `waffle-v0.4.5`, whose resolver lives in `waffle-sockets.o`; `abort()` now ends the process by `SIGABRT` after running an installed handler.
- Under Node, `nodeWorkers()` from `@waffle-os/runtime/adapter/node` runs the filesystem kernel, process owner, Preview 1 and notification Workers on `worker_threads` from the package's own Worker entries; pass it as `createRuntime({ workers })`. The package adds `node` export conditions for those Worker entries.
- Guest programs can open UDP sockets (`SOCK_DGRAM`). Datagrams between loopback addresses stay inside the runtime, and `runtime_net` gains `sendto` and `recvfrom`. A datagram to a non-loopback peer goes through the `datagram` member of the sending process's `NetworkEgress` record; without one, external UDP fails with `ENETUNREACH`. A thread asking for a UDP descriptor's type gets `SOCKET_DGRAM`, as the main thread does.

## 0.0.177

### Patch Changes

- The filesystem kernel holds each descriptor slot's exact WASI grant (rights base, inheriting rights and preopen name) and authorizes `path_open` against the directory slot's grant when the open commits. `fd_close` and `dup2` settle when the slot changes and reclaim the old description afterwards, so they no longer wait on another thread's direct-plane pin. Threads of one process all see the same grants. Custom filesystems passed as `WasiOptions.fs` (through `@waffle-os/runtime/adapter/worker` or `@waffle-os/runtime/adapter/node`) must update: `FileSystem.retain(handle, intent)` now returns the `FileHandle` the new reference owns, either `handle` or a new handle when the open needs its own description, instead of `void`, and `path_open` uses the returned handle.
- The kind and cell tables that guest JavaScript can reach in a Worker are frozen. A guest write, new key or delete on them now throws instead of changing what the runtime decides.
- A fault inside the process owner's doorbell loop now restarts the loop on a later task. A fault that repeated on every scan used to recurse until the stack overflowed.
- Under Node, `SharedFilesystem.dispose()` now settles. It could stay pending until the process exited, because the exit-lock grant that prompts the kernel's exit proof never arrives there; a host `terminate()` that returns a promise, as Node's `worker_threads` does, now prompts that check when it settles.
- The pinned wasi-libc is now `waffle-v0.4.2`, and one tag names both the `wasm32-wasip1` and `wasm32-wasip1-threads` sysroots. The exec functions now live only in the opt-in `waffle-process.o`, so `libc.a` no longer references an undefined `execve`, and `libc.a` now provides musl's netdb functions such as `getprotobyname`. Programs such as CPython link against the Waffle sysroot again.
- `ProcessService.workerMemory()` keeps a stopped Worker's row until its exit proof releases the Worker's shared-memory reservations, so a missing row reliably means the reservation was released.
- Disposing the runtime from a `launching` trace observer now cancels that launch: the launcher is never called. Before, the launch could continue after disposal. A `launching` event now marks the launch attempt rather than adapter entry.

## 0.0.176

### Patch Changes

- 82727bf: `waffleHostInterface` is now 6. Guests check executable access with the synchronous `runtime_proc.exec_access(path_ptr, path_len, cwd_ptr, cwd_len) -> i32` import, which replaces `access_start`, `access_take`, `access_cancel` and poll kind 5. Program families and guests built for an earlier interface must be rebuilt for this runtime.
- 7f7477f: A startup that `workspaceOwnership.signal` abandons now always fails `filesystem.ready()` with the signal's reason. A memory filesystem's `ready()` could resolve instead, because its kernel answered before the abandoned startup settled.
- 056c706: Disposing a runtime no longer waits forever on a filesystem kernel that stops answering. Disposal first ends the kernel's workspace lock waits, a startup's included, its file lock waits, its watch reads and an undecided takeover consent, then any guest still waiting on a pipe, terminal or socket; from then on a kernel that answers nothing for `filesystem.shutdownTimeoutMs` (default 10,000 ms) while a request waits on it, including requests already in flight, is stopped, and so is one that cannot be sent that first request. Waits on guest code never count. The page is freed once the kernel Worker stopped, and `dispose()` rejects with a `VfsOwnerLostError` saying writes the kernel had not synced may be lost. A kernel that cannot be stopped is reported with that loss, and the page stays reserved. The same deadline retries the stop of a runtime construction that failed after its filesystem started. `shutdownTimeoutMs` and `releaseTimeoutMs` now reject `null` and delays above 2,147,483,647 ms with `EINVAL`.
- f6d95b6: Spawning is fast again in Safari and other WebKit browsers. A guest now writes its spawn request into its own shared request area and rings the process owner's doorbell, instead of sending a message. On iPhone 17 Pro simulator Safari, a spawn without inherited descriptors takes about 0.8 ms, against 0.7 ms before the process-owner Worker. On Linux x86-64 WebKit, the message-based request had added about 2.4 ms to each spawn.

## 0.0.175

### Patch Changes

- 59e46f7: `runtime.dispose()` after a startup that an already-aborted `workspaceOwnership.signal` abandoned now resolves instead of rejecting with `EBADF`.
- 69d0ea9: A running runtime now returns each process's filesystem lane once nothing can reach it: when its Worker physically stops, when the process-owner Worker reports its image dropped, or when a page-hosted command's filesystem work settles. Before, every spawn, exec or `runtime.run` charged lanes that came back only through a `FinalizationRegistry` callback, so a bounded `sharedMemory` budget could shrink with each process until spawns were refused. Memory group members still keep their lanes until the group's exit proof.
- d54f968: Disposing a runtime now returns at once the shared-memory charges whose backing is provably unmapped: filesystem lanes and request arenas that went only to the runtime's own Workers, idle or retired groups whose every member proved its exit, and admission headroom. Before, they stayed charged until a `FinalizationRegistry` callback ran, and ECMAScript never promises one will. On a bounded `sharedMemory` declaration, a runtime disposed and created again could find its budget still full and refuse new allocations. Control buffers, pipe registries, buffers handed out beyond the runtime, each group buffer `MemoryGroupHandle.buffer()` returned, a group with a member that never proved its exit, and everything after the filesystem's Workers failed to stop, at disposal or at startup, keep their charges. A native allocation refusal still lowers the page cap while backing awaits collection, counting that backing, so its bytes come back below the cap once collected.
- dfc0844: Preserve raw bytes in startup mount paths so they do not collide with UTF-8 names.
- 84446b2: A Vite build of an app that uses the runtime now contains no raw TypeScript files. The default OPFS I/O Worker, which a page starts when it passes no filesystem Worker of its own, is now its own JavaScript Worker entry; before, a production build pointed it at a copied `fs-worker.ts` that the browser could not run. `VfsWorkerHostClient.create()` and `open()` now require `worker` and no longer take `workerUrl`; their unused default kernel Worker URL is gone, and so is `opfsIoWorkerUrl`.
- 3e915a4: Known issue: on WebKit (Safari), spawning a child is slower than in 0.0.174, by about 1.5–2.5 ms with no inherited descriptors and more when a VFS file is inherited, because spawn requests now reach the process owner through a Worker message routed via the page. A shared request area with an `Atomics.waitAsync` doorbell, which brings spawn latency back to within about 0.1 ms of 0.0.174, is in progress for the next release.

  Spawning now runs in a dedicated process-owner Worker instead of a transaction inside the guest. A guest that is killed or stopped partway through a spawn, or whose filesystem Worker dies, no longer leaves a half-created child or a held pipe end behind.

- fff1475: Attached iOS Safari sessions allow 60 seconds for WebDriverIO requests so the first navigation can complete after a cold boot. Set `native.connectionRetryTimeout` in the framework host options to override the timeout in milliseconds. The retry count stays at zero.
- 2278e45: Browser workspace removal, including the background sweep that finishes interrupted removals, no longer deletes a volume whose IndexedDB control record names a newer schema. It fails with `UNSUPPORTED_FORMAT` before changing anything and leaves the tombstone for a build that can read the volume.
- a79dfd3: Reject invalid disk mount paths before opening workspace storage.
- 30b6548: Worker processes now finish correctly when their parent reaps and collects them mid-exit. `WorkerProcessClient.exit` takes a typed `{ kind: "exited" | "signaled", code }` request, validates it, and returns the outcome that won. It shares one completion path with `defaultSignal`. While the incarnation's observation is live, a collected process returns its selected outcome instead of throwing "process incarnation was collected". It never adopts a successor's exit from a recycled slot. The `revokeProcess` hook again receives the client's own transport, adapter data included, and a hook failure no longer suppresses the exit notice.
- bc7c3c3: Browser workspaces now finish a removal that a closed page left queued: the next `list()` or `create()` deletes the workspace's database in the background, skipping any workspace another owner still holds. A workspace catalog store's `listRecords()` now returns `{ records, pendingRemovals }` from one read.

### Known issues

- On WebKit (Safari), a page that uses IndexedDB-backed workspaces can occasionally crash its WebContent process while disposing a second workspace in the same page. The crash comes from the browser engine, happens intermittently under heavy CPU load, and is being investigated.

## 0.0.174

### Patch Changes

- b23ddfa: Keep filesystem forks and runtime host transports working after an embedding application replaces browser globals such as `MessageChannel`.
- e3fc537: Large directory lookups and recursive file listings now arrive in smaller messages and still return the complete listing. If the filesystem worker cannot send a reply, the request rejects with an error.
- 9b2f7b0: The browser runner checks for the bundled Firefox executable before starting a non-persistent launch. A missing installation now reports the install command without leaving a temporary profile in the caller's directory.
- 2fa6bc5: The Playwright page runner waits for pending launches and removes browser profiles and artifacts after shutdown is confirmed. If a launch hangs or the runner cannot confirm process exit within the cleanup deadline, it reports unconfirmed cleanup and retains the scratch directory for the supervisor.
- 355dca0: Page-runner cleanup now deletes the IndexedDB database created by a named filesystem. When reporting an allocation directly, pass the physical `waffle-diskfs-${prefix}-${run}` name to match `ownedDatabase(prefix)`. Host-driven cases still receive the logical filesystem name from `host.allocateDatabase(prefix)`.
- 6fe58f7: Finish an in-flight pipe slot reservation before stopping its Worker so surviving writers receive the hangup when the last reader exits.
- `mounts.list()` shows an unmount's removal even when the disk close afterwards fails, and clears the page's mount table once owner loss or worker failure is latched (#882).
- a1c2d39: Require the Worker bootstrap claim when decoding inherited filesystem identities, virtual machine-ID files, and tagged outcome diagnostics.
- Workspace catalog rows can hold a small app-defined JSON object (up to 4 KiB, optionally conditional on the version the caller read), so a landing page can list workspaces with their titles or icons without mounting a disk (#808).
- `workspaces.list({ liveness: true })` and `inspect()` with the same option report `openElsewhere`: whether another page, tab or runtime has the workspace open (#810).
- The page that owns a workspace is asked before another tab takes it over. `workspaceOwnership.onReleaseRequest` and `releaseTimeoutMs` (and the same options on `workspaces.open`) let it save its work and answer `"release"` or `"decline"`; a decline, a failed checkpoint or a timeout keeps the workspace and reports `busy` with reason `"declined"` (#811).

## 0.0.173

### Patch Changes

- 3217c6b: diskfs now reclaims space automatically. A writable volume collects garbage once its storage has grown past the live data by a share of that data. It collects during quiet periods, or immediately when writes never pause, so workspace storage follows what the workspace holds instead of growing with every byte ever written.
- f516642: Match the virtual `/etc/machine-id` using the exact path bytes, including through symlinks.
- 1c9d1b1: A program with many filesystem watches open, such as a dev server watching a large project, now collects changes with one kernel call per saved file instead of one call per open watch. With 1,500 directory watches and three saved files, `watch_next` used to make 1,500 kernel calls; it now makes one.
- 253536e: Page filesystem methods now keep every file name exactly. A name that starts with U+FEFF, or holds bytes that are not valid UTF-8, used to lose that detail on its way to the page, so `link` and `﻿link` (or raw `0xff` and a literal `�`) showed up under one key in `lookup()` and `listFiles()`, and a lookup of that key could return the other file. Invalid bytes now appear as escapes `\uDC80` to `\uDCFF`, the same spelling the WASI layer uses, and any listed name can be passed back to `lookup()`, `readFile()`, `move()` or `remove()`. Recursive `remove()` of a directory holding such a name no longer fails. Ordinary UTF-8 names are unchanged.
- 17306a8: On WebKit, opening a workspace right after another tab closes it now retries OPFS lock errors for up to one second, while the closing tab's sync handles are released. After that second, a lock error fails on the first attempt instead of being retried.
- 3e939e8: `lookup()` on a directory now gives each listed child its own modification and change time. Before, every child reported the directory's times, so a listing and a direct `lookup()` of the same file could disagree.
- c22c5ca: Preparing from source no longer hangs for five minutes when the registry stops sending the pinned network translator: the stalled download is dropped after about ten seconds and retried. An explicit `BUN_CONFIG_HTTP_IDLE_TIMEOUT` still applies.

## 0.0.172

### Patch Changes

- 77ffda8: Export the VFS error, durability and stat types. The root and `./workspaces` entries now export `Errno`, `VfsErrnoError` and `ErrnoCode`, plus every type their filesystem and workspaces signatures name. `RootedFilesystem.stat` returns the new `VfsPathStat` export; the root `PathStat` still describes `runtime.filesystem.stat`.
- 3d1d633: Fix guest Workers that Firefox never finished terminating when a process ended right after start, for example on Ctrl+C. The broker now terminates a guest Worker that has not claimed its bootstrap before it closes the other end of any port the guest was given (filesystem lane, notification relay, network, graphics). A shared claim word decides by one compare-and-swap whether the Worker starts or is retired. Every runtime-owned capability record the bootstrap carries holds that word, including the nested filesystem identity, the pipe registry, inherited pipe and pty tokens and the outcome, and every reader of one claims it first, so custom workers claim automatically and a running guest is never terminated early. Revoking a reaped filesystem identity no longer undoes the reap, so stopping a crashed guest that left a filesystem section open no longer hangs. Firefox otherwise leaves a Worker that handles a port whose peer already closed waiting forever to entangle. Revoking a Preview 1 network now stops serving requests, and its port closes when the launch is disposed.

## 0.0.171

### Patch Changes

- a62ca50: Cancel hung IndexedDB/OPFS disk opens on runtime disposal, restore `/dev/stdin`/`/dev/stdout`/`/dev/stderr` and `/proc/self/fd/N` descriptor reopening across mounted `devfs`/`procfs`, and enforce file read and directory search modes in page-side `readFile`.

## 0.0.170

### Patch Changes

- 5c2ca76: Complete Phase 5 of the Waffle VFS architecture cutover and bound browser workspace IndexedDB deletion:

  - Route the browser runtime, WASI Preview 1 adapter, thread service, Unix domain socket scopes, cooperative takeover, and standalone `@waffle-os/runtime/workspaces` API through the single kernel-worker VFS (`packages/waffle/vfs/`) and remove the legacy `fs/` and `search/` implementations.
  - Bound `indexedDB.deleteDatabase` in `@waffle-os/runtime/workspaces` (`workspaces.remove(id, { timeoutMs })` and `BrowserWorkspacesOptions.deleteTimeoutMs`, default 1000 ms). When Firefox holds a closed page's IndexedDB connection after releasing its Web Lock, `workspaces.remove` returns `{ status: "queued", settled }` once `onblocked` fires or the bound elapses while keeping the exclusive workspace lock held and the workspace tombstoned until native deletion completes.
  - Fix strict DOM consumer typechecking (`Uint8Array<ArrayBuffer>` for `crypto.getRandomValues` in `vfs/devfs.ts` and `vfs/diskfs/public-ops.ts`), handle `SharedArrayBuffer`-backed `/dev/urandom` reads safely, and widen `tsconfig.dom-consumer.json` to cover all public runtime and VFS entry points.

## 0.0.169

### Patch Changes

- 648338e: Breaking pipe-layout change: the host and every bundled worker must use the same `@waffle-os/runtime` version. The pipe header grows from 40 to 48 bytes and now carries a layout version at byte 44. Attaching a pipe buffer from another layout, or one with too few bytes, throws an error that names both layouts. Runtime builds before this one cannot detect a newer buffer and may misread it, for example as a hung-up pipe, so bump the host and any prebundled worker together.

  Coordinated pin bumps: bash-web (bump, rebuild and publish its prebundled `./worker`), then bun-wasm (Waffle and bash-web together), and sprockt (move both runtime pins, `@waffle-os/runtime` and the `waffle` alias, together and rebuild the bash-web and Bun workers it bundles from source).

  Relay pipes no longer report bytes twice. The relay brackets every move of bytes between a writer ring, its staged chunk and a delivery ring with a generation word. A reader whose readiness scan finds a move in progress waits on that word until the move ends, then scans again, so every scan returns a consistent count. If the supervisor dies inside a move, disposing the pipe releases a waiting reader with the closed endpoint's readiness. A reader that drained its delivery and polls for EOF now waits for hangup instead of seeing POLLIN with nothing to read, and a zero-timeout poll that overlaps a delivery still reports the bytes a read returns.

## 0.0.168

### Patch Changes

- 697e16f: Allow `scope: "indexeddb"` on `openIdleWorkspace` and `deleteWorkspace` so IndexedDB-only fast-mode callers work cleanly in browser contexts without OPFS (such as WebKitGTK / Safari Private Browsing).

## 0.0.167

### Patch Changes

- 705fe30: Classify directories opened via Node WASI `path_open` without `O_DIRECTORY` using `fd_fdstat_get` so `DescriptorTable` records them as `directory` rather than `file`.

## 0.0.166

### Patch Changes

- b7b159c: Declare `"sideEffects"` in `@waffle-os/runtime`'s `package.json` (listing only worker/script entrypoints) so bundlers tree-shake unused process-service modules from the v4 `@waffle-os/runtime/adapter/host` and `@waffle-os/runtime/adapter/worker` barrels, preserving pay-for-use loading for downstream consumers.

## 0.0.165

### Patch Changes

- 234f572: Fix broken type re-exports in `@waffle-os/runtime/preview` (`PreviewRequestOptions`, `PreviewHostDispatcher`, `PreviewHostInput`), restore `"safe"` on `RuntimeOptions["filesystem"]["mode"]` to match `VfsMode`, and include `adapter/`, `preview/`, and `workspaces.ts` in Waffle's TypeScript checks.

## 0.0.164

### Patch Changes

- 9bd0e3e: Surface `appliedVersion` on `writeFileDurable` checkpoint failure (keeping `OWNER_LOST` `undefined`), expose stable `nodeId` on `RootedPathStat`, add `requireDir` and `noCreateInSymlink` guards on workspace-rooted mutations, and allow confined absolute symlink targets across all rooted operations including both sides of `move`.

## 0.0.163

### Patch Changes

- 0773312: Recover process activation after clean startup program rollback while fencing dirty uninstall/rollback
  failures, make program collection registration linear in family size, add bounded
  `runtime.filesystem.readFile(path, { maxBytes })` across memory, persistent, and attached-tab routes,
  and remove `proc/intrinsics` wrappers from strictly page-only runtime modules.

## 0.0.162

### Patch Changes

- e6eb36b: Wait for npm to serve the host-interface-4 runtime and relay archives before creating their GitHub releases.

## 0.0.161

### Patch Changes

- 9e0fd5b: Adopt host interface 4 and the scoped runtime exports. Waffle supplies browser workers by
  default and provides a Vite plugin for worker bundling and cross-origin isolation. Applications
  can use rooted filesystem operations, durable save receipts, rooted watches, idle workspace
  recovery, and runtime-owned listener snapshots.

## 0.0.160

### Patch Changes

- Add guarded cooperative opens that validate the original path before confirming a declared logical descriptor alias. Cooperative guests reopen the retained endpoint through its descriptor, with root and source rights enforced. The standard Preview 1 open contract remains compatible.

## 0.0.159

### Patch Changes

- Restore ordinary `wasi-libc` opens of regular-file aliases such as `/dev/fd/N` and `/proc/self/fd/N`. The reopened descriptor has a fresh offset and receives requested mode-mutation rights only when the source descriptor holds those rights. Root preopen and inode access checks still apply. Explicit `runtime_proc.fd_reopen` returns `ENOTCAPABLE` when the source descriptor lacks a requested mode right.

## 0.0.158

### Patch Changes

- Browser `runtime_fs.path_permissions_get` accepts `LOOKUPFLAGS_SYMLINK_FOLLOW` in bit 0, aligning with `path_filestat_get` and Rust `WasiAbi::stat` in BashWeb. Bit 0 follows a final symbolic link. Passing zero leaves a final symbolic link unfollowed unless the path ends in `/`, which requires a directory. Other flag bits return `ENOTSUP`.

  - Browser `path_open`, `fd_fdstat_set_flags`, and `runtime_proc.fd_reopen` reject unsupported `DSYNC`, `RSYNC`, and `SYNC` flags with `ENOTSUP` before changing files or descriptors. Explicit `fd_sync` and `fd_datasync` continue to invoke the backend barrier.
  - The Node WASI adapter accepts `DSYNC` and `SYNC` at open when the corresponding native flags are available. It rejects `RSYNC`, unavailable flags, and attempts to change synchronous flags on an open descriptor. It reports tracked WASI flags so a guest can update other descriptor flags.
  - Browser `runtime_fs.path_filestat_set_mode` and `runtime_fs.fd_filestat_set_mode` change regular-file and directory mode bits and update the inode's `ctime`, including across hard links or through a retained unlinked descriptor. Separate descriptor rights gate each operation and regular-file reopen preserves the source descriptor's mode-right restrictions.
  - Inode metadata, persistent storage, and workspace archives support mode masks `0777` for regular files and `01777` for directories. Creation and saved-metadata defaults remain `0600` and `0700`. Owner bits govern effective read, write, and directory-search access, and the program registry continues to govern executable admission.

## 0.0.157

### Patch Changes

- 2f1bdf9: Add existing-only IndexedDB opens, advisory file locks, guest pseudoterminals, virtual `/etc/machine-id`, public `filesystem.stat`, and browser transport and multi-tab fixes.

  - `IndexedDBStorage.open` and `IndexedDBStorage.openCommitted` accept `createIfMissing: false` to open an existing database without creating a new one. If the database is absent, Waffle aborts the upgrade transaction while holding the maintenance lock, waits for cleanup before releasing the lock, and rejects with `IndexedDBStorageMissingError` without allocating epoch 1.
  - `runtime_fs.fd_flock` and `runtime_fs.fd_lock` add inode-keyed advisory file locks for open-file-description whole-file locks, POSIX process-scoped byte-range locks, and Linux OFD byte-range locks.
  - `runtime_proc.pty_open`, `runtime_proc.pty_resize`, and `runtime_proc.pty_size` let guests open bidirectional pseudoterminal pairs, update shared geometry with an atomic resize sequence, and read back `[cols, rows, seq]`.
  - Guests can read a stable, read-only 33-byte virtual `/etc/machine-id` derived from the workspace UUID or set with `machineId` on filesystem or WASI options, and pages can read it from `runtime.filesystem.machineId`.
  - `runtime.filesystem.stat` returns single-path `PathStat` metadata without reading file bytes or listing directory children, and the package exports `PathStat` and `StatOptions`. Failed `SharedFilesystem` mutations no longer replay their errors onto later `drain()` calls because each mutation promise owns its own rejection.
  - `SharedFilesystem` caps concurrent host async requests at 256, one quarter of the 1,024-request transport quota, and queues extra callers in FIFO order so bursts do not exhaust the quota or block overflow `take` follow-ups.
  - Multi-tab Host and Peer handling renews a lapsed Host lease on Peer reads, writes, `statPath`, `flush`, and `chunk-get` instead of failing with `ECANCELED`. Terminal Host failures cancel the background checkpoint timer and stop stale `ok: true` Peer replies, and runtime disposal finishes cleanly after shared-host ownership loss.
  - `PreviewRouter` adds `close()`, tracks and closes open socket tunnels on unregister, server replacement, or peer close, and sends liveness pings configured with `socketPingIntervalMs` and `socketMissedPings` to drop silent tunnels.

## 0.0.156

### Patch Changes

- 5b04bb4: `PersistentBackend` now detects sequential cold descriptor scans and fetches a page-aligned 1 MiB readahead window (bounded to half the cold-read cache budget and clamped to EOF) into `ColdReadCache` in one storage read, reducing storage round trips when sequentially reading large cold files while keeping the 64 KiB transport page size unchanged.
- b329a95: Guests can check a list of candidate paths in one filesystem request with the new `runtime_fs.path_probe` import, which returns the first one that names a regular file or a directory. Module resolvers use it instead of one stat round trip per candidate.

## 0.0.155

### Patch Changes

- b9cf302: `IndexedDBStorage` now tracks recovery payload roots in O(1) via `PayloadSizes` instead of rescanning the entire tree, both bases, and every journal on every commit, runs payload chunk SHA-256 digests with bounded concurrency without copying owned single-chunk buffers a third time, clones persistence batches directly instead of calling `structuredClone` over `upserts`, and writes new payload keys directly after the epoch check without per-key `data.get` lookups.
- 2f96081: A persistent workspace under load no longer fails filesystem calls with `ECANCELED` ("host lease expired") during a large write burst such as `bun install`. The Host's lease check no longer waits for the workspace's own IndexedDB checkpoint to finish, and a call whose lease lapses between two checks renews it instead of failing.
- 03b4fec: Add bounded batched `watchDrain` and `runtime_fs.watch_next` with O(1) watch readiness tracking so guests with many open watches drain only ready subscriptions without per-watch polling round trips.

## 0.0.154

### Patch Changes

- b24d6b2: `PersistentBackend` now reconciles dirty-admission debt after a commit even when concurrent writes arrived while storage was persisting, maintains namespace metadata bytes incrementally in O(1), and skips idle background checkpoint ticks when nothing changed. Cold package installs no longer accumulate stale dirty debt across completed checkpoints and stall in `waitForDirtyCapacity`.
- 444fd2e: A filesystem client no longer sends a discard message for a reply the service keeps nothing for: an inline reply to stat, create, write, append, grow, resize, setTimes, setMode, read or readlink. Resolves, stages, walks, watches, workspace reads and overflowing replies are still discarded at once, as before. Requests also omit an absent publication admission, so the service decodes them on the plain JSON path.
- 18e9436: Listing the registered files of a shared filesystem no longer walks the whole 32,767-slot identity table each time. Persistent checkpoints and clean-cache eviction use that list, and it now comes from a per-state index checked against the table's registered-slot count.
- 8bd8e78: Filesystem requests no longer wake every connection's revocation watcher. Revocation, reap and transport failure now also bump a second word in the shared signal, and the fs worker's per-session watchers and the clients' revocation monitors wait on that word alone. A package install's fs worker used to take about five extra tasks per request just to re-check revocation.
- b15d5db: The filesystem service no longer rescans every transient capability after each request. A scan runs only when the set is over its bound, when something was unlinked since the last scan, or while an unlinked capability is still referenced. Unlinked files are still collected as soon as their last reference goes.
- 423ec71: The first read of a file from a saved IndexedDB workspace takes one transaction instead of one for the manifest plus one per 64 KiB chunk, and looking up a stored file's size no longer scans the whole file tree. Every chunk is still checked against its stored SHA-256 checksum before any byte is returned.
- e6f8031: Reopening a saved IndexedDB workspace reads every stored file's manifest in one request instead of one transaction per file. A 17,000-file workspace now opens in about 0.4 to 0.7 s instead of 2 to 5 s in Chromium, Firefox and WebKit.
- b30cf56: A persistent workspace no longer fails running filesystem calls with `ECANCELED` ("host lease expired") when its lease renewal timer runs late behind a long task. The Host renews the lease and retries the call. A call still fails when another tab has taken over, the Host is stepping down, or the workspace is closing.
- 2954b6f: A page now runs one notification relay Worker for all its processes instead of one per process, and the relay waits on filesystem, network and process words only while a process is blocked in a notification wait. A process that never blocks there, such as Bun on the Browser engine, starts no blocking-wait Workers and costs the relay nothing. Filesystem revocation and reap now advance the watch word as well as notifying it.
- 07e624e: Guests can ask for a canonical path in one filesystem request with the new `runtime_fs.path_realpath` import, instead of one `path_readlink` per path component.
- 2522750: `PreviewServer.request()` takes an optional `{ signal }`. Aborting it closes the guest server's connection for that one request, and the sink hears nothing more.

## 0.0.153

### Patch Changes

- b1b3746: `startCommand` now gives the command pipes for the standard descriptors it provides, as a captured command gets on Unix, so `isatty` is false and programs do not colour their captured output. Pass `terminal: true` to present them as a terminal instead.

## 0.0.152

### Patch Changes

- 7f79856: Multi-tab `flush()` and descriptor `sync()` now enforce strict barrier ordering on both Host and Peer tabs: barriers wait for earlier in-flight writes (including cold file hydration, dirty-capacity retries, chunked uploads, and failover queues) and hold later Host or Peer writes behind active barriers. Cancelled cold writes and chunked uploads abort before committing and release staged Host upload buffers via settlement-tracked aborts, and `FilesystemService` retains descriptor `sync()` targets until the barrier settles so an immediate `release()` cannot invalidate a queued sync.
- 665ec3f: `activated()` no longer hangs in WebKit when two pages register the same service worker at once. A worker already in the registration's active slot now counts as activated; only an installing or waiting worker is awaited.

## 0.0.151

### Patch Changes

- 9434640: Processes can now check whether another process or job exists without sending a signal, like POSIX `kill(pid, 0)`. `runtime_proc.kill(pid, 0)` checks an execution handle, `runtime_proc.kill_job(job, 0)` checks a job, and the new `runtime_proc.probe_process(pid)` checks a logical PID. Each returns `0` when the caller can signal the target or fails with `EPERM` when the target exists in the same root outside the caller's control. Missing targets and targets in another root fail with `ESRCH`. Exited processes still exist until collected. Probes wake nothing and change no state.

## 0.0.150

### Patch Changes

- 41cbd84: Support regular-file reads, writes, appends, and worker error diagnostics on `MultiTabBackend` when direct shared-memory file I/O is disabled, keeping shared file offsets atomic across signals, cancellation, and host failover. Also prevent unrelated filesystem wakeups from delaying or outliving `poll` deadlines, fix multi-buffer reads with empty leading iovecs, and expand file-descriptor conformance coverage across all storage backends.

## 0.0.149

### Patch Changes

- b20308c: Add `startCommand` options to run cooperative compiled guest modules, such as Bun, with `programs: "guest"` and to stop the remaining process tree when the first process exits with `onLeaderExit: "stop"`. Both options preserve the existing behavior by default.

## 0.0.148

### Patch Changes

- c0cc42a: Add multi-tab shared persistent filesystem support via `whenBusy: "attach"`. Multiple same-origin tabs can attach to, read, write, and watch the same live IndexedDB or OPFS workspace with automatic host election, failover, and cross-tab `fs.watch` propagation.

## 0.0.147

### Patch Changes

- 89049f7: Pipelines between programs no longer move one write every 4 ms: the page's pipe relay yields with a message-channel task instead of a clamped zero-delay timer. Guests that poll for signals between work steps no longer pay for two full scans of the signal table when nothing is pending.
- 492d6bf: Small writes and package installs run faster. Repeat reads of unchanged stored files can use an in-memory cache, and the client keeps path lookups cached through large builds. The npm package no longer includes tests, and the pipe registry reserves less memory. Opt-in Wasm trap diagnostics can annotate trap frames with function names.
- 26bb243: Symbolic links with absolute targets now work when a process's `/` is the filesystem root: the target is followed from `/`, `..` climbs above the starting directory and stops at `/`, and more than 40 links in one lookup fail with `ELOOP`.
- 15658cc: Keep thread, terminal and GPU waits and filesystem teardown moving on WebKit, which can lose the wake for an `Atomics.waitAsync`.

## 0.0.146

### Patch Changes

- 4e70af9: Expose startup markers for runtime initialization.
