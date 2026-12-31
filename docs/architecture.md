# Kernel architecture

The page owns one runtime and controls its lifetime. The
[ownership map](architecture/owners.md) lists which modules can import each
implementation. The [host ABI](host-abi.md#import-index) lists guest calls.

The [kernel core](../crates/kernel/) is written in Rust and compiled to WebAssembly.
The page loads it as `kernel.wasm` at every start and shares the compiled module with its Workers.
The first program that runs JavaScript in its Worker also loads `kernel-lanes.wasm`.
TypeScript starts Workers, runs programs and manages the volume file.
Applications use the same API on every host. See [supported calls](status.md).

## Who does what

The kernel has no Worker of its own. Its tables (processes, open files, pipes, terminals, sockets)
and the file store lie in shared memory. Ordinary program Workers use these tables directly,
under one lock, so most system calls send no message.

| Part             | Work                                                                              | Entry in `packages/waffle/`         |
| ---------------- | --------------------------------------------------------------------------------- | ----------------------------------- |
| Page             | Makes the shared memory, starts the first Workers at once and others when wanted  | `kernel/page/`, `runtime.ts`        |
| Program Workers  | Compile, start and run programs, and answer their system calls                    | `kernel/worker/worker.ts`           |
| Lane Worker      | Answers the system calls of programs that run JavaScript in their Worker's realm  | `kernel/lane/worker.ts`             |
| Disk Worker      | The only one that touches OPFS. Without storage, it keeps the files in its memory | `kernel/page/disk-worker.ts`        |
| Admission Worker | Checks and rewrites large programs while other programs can run               | `kernel/worker/admission/worker.ts` |
| Core             | The tables, the file store in memory, and the calls that work on both             | `kernel/core/`                      |
| Volume           | The file format on disk: a log, a tree of files, and a map of the space in use    | `store/disk/`                       |
| Display service  | Presents shared pixels and replays WebGPU commands                                | `browser/display/`, `browser/gpu/`  |

`kernel/core/` loads the core and calls it. [The ownership map](architecture/owners.md#owners) says who may import that.
`kernel/abi/imports.ts` holds the imports a program can call. One that isn't built yet answers
`ENOSYS`.

## How a program waits

Programs share Workers. One that has to wait suspends its stack through JavaScript Promise
Integration, and its Worker runs another one meanwhile.

A program that runs JavaScript in its Worker's own realm could change whatever that Worker can
reach. So it gets a Worker of its own, without the kernel's memory. It has two small buffers that no
other process has, and the lane Worker reads its calls from them.

The page says which files hold such programs, and which [adapter](guides/program-adapters.md) each has.
It writes the number of the file and the time of its contents into a table that all Workers share
(`kernel/late/adapted.ts`), before the file has any contents that could run. A Worker asks this table
about the file that it has opened, and gives the start to the lane Worker, which asks again. So no name,
copy or change of a file can bring other code together with somebody's adapter. The page starts the lane
Worker with the first such program.

## A program's memory

A Worker keeps the memories of programs that have ended and uses them again, so a memory can be
larger than its program knows. It clears what the program before has left, and the kernel takes no
address behind the end that the program counts. A program that writes there by mistake may not trap,
and finds its own bytes again if it grows that far.

## Which programs the kernel trusts

A prepared program has the checks that let the kernel stop it, and functions that the kernel calls
when it forks. The kernel runs it as it is only when somebody vouches for its bytes: the system
image for its own programs, or the page with a receipt from the program's build (`prepared` in a
package, or the option `preparedReceipts`). The page keeps the SHA-256 of each such program in a
table that all Workers share (`kernel/late/vouched.ts`), and writes it there before the first
command for the option, and before it puts the bytes into a file for a package. A Worker hashes what
it is about to compile and looks it up. A saved workspace can have a copy of such a program that
somebody starts earlier. The Worker refuses that copy, and looks again once the table has grown. It
never goes by the path, because programs can write to the file. What the build has written into a program, such as its
version and what its preparation has replaced, counts only for bytes that somebody vouches for.

A later page can have another build of the program, and no receipt for the one that was copied. So a page
with a saved workspace writes the hashes down in the site's IndexedDB (`kernel/page/own/remembered.ts`), and the
next one puts them into its table. Only programs of the system image and of receipts get there, never what is
in a file, and programs can't reach the browser's databases. A row counts only for the revision of
Wafflify and the format that the page itself runs. There are at most 512, and the one that no page has
vouched for longest goes first. The page's own programs never lack a number because of them: when the
table is full, one of its own takes the place of a hash that nobody has looked for yet. A clear of the site's data takes them away together with the workspace.
The page starts without waiting for the database. A Worker that finds an unknown program in the first
moments waits for the answer, for one second at most.

For an unprepared binary, Waffle checks the module and inserts interrupt
checks before compilation. A program with shared memory also gets checks
around atomic waits. It can start threads. A continuation fork requires
[build-time preparation](guides/threads-and-fork.md#resume-both-sides-of-fork).

## How a Worker starts

A new Worker takes a Web Lock of its own and tells the page. It touches nothing that others use before
the page has found that lock taken and says so. The Worker never asks for a lock of the page. Chromium
keeps a page for a person who goes back, and ends it as soon as anybody asks for a lock that the page or
one of its Workers has. So the page asks once for the lock of each Worker: the same request first shows
that the Worker lives, and later that it has ended.

## How a Worker ends

The page marks a Worker, ends its processes, stops it, and waits for proof that it is gone. Only
then does it use the Worker's number again. The proof is a Web Lock, which the browser gives back
when its holder ends, however that happens.

## Files on disk

A workspace is one file in the origin private file system. The disk Worker writes changes as groups
into a log. A group counts only when all of it is there, so a crash leaves the volume as it was
after an earlier group. From time to time the log goes into the tree of files. One tab at a time
holds the volume's lock and its open file.

## Files in memory

A page without storage has an ordinary volume too, but its file is in the disk Worker's own memory.
So contents, names and the table of files leave the shared memory as they do for a disk, and the
Worker's memory grows and shrinks with the files. Nothing is saved, and `sync` has nothing to wait
for. The Worker starts only when a quarter of the shared pages is changed, when fewer than a quarter
are free, or when somebody finds a table full, so a page with few small files never has it. If it
ends, all files are lost, and programs get I/O errors.

With a saved root, [`/tmp`](vfs.md#mounts) belongs to the disk volume.
Waffle empties it at startup. The default `/run` and `/dev/shm` mounts stay in memory.

## GPU service reader lifetime

Each activated display service owns one fresh 64-byte counted admission allocation. The page
installs it before sending any open. A command reader admits the complete physical ring read,
including padding, exceptions and tail stores. Scheduler visits and later native callbacks enter
again. No admitted section spans a promise or task.

Service failure closes that exact service's reader admission synchronously. The page selects
original transport terminals, joins all admitted sections, then settles those same controls
again before requesting termination. `Worker.terminate()` is a separate cleanup request.
An abandoned admitted section leaves retirement pending. A failed join or stop keeps the Runtime,
allocator and singleton guard owned. Replacement GPU activation waits for successful old-service
bookkeeping and uses new grants and surfaces.

Healthy Runtime suspension instead closes new display admission synchronously and revokes every
grant through normal cooperative cleanup. It awaits their actual acknowledgements before closing
and joining the service reader allocation and requesting termination. If an acknowledgement is
still missing after `filesystem.shutdownTimeoutMs` (10 s by default), the page terminates the
service Worker and `dispose()` rejects, after the files have been saved. The page can't clear a
canvas whose Worker no longer runs, so its last picture stays until the canvas is removed.

Normal grant revocation keeps peer admission open. Its irreversible local lease rejects new
frames immediately. The service queues cleanup after all active callback frames return, then
queues a separate acknowledgement. A reentrant native map fill may finish its admitted copy before
that boundary. Neither reentry nor a microtask acknowledges retirement inline. Cleanup errors
remain retained.

Visible canvases belong to the service surface lifetime, not the carrying grant. The page sends
an ordered private ID registration before the first canvas transfer, without activating a service
when a surface is merely created. A retired grant may deliver that registered canvas under service
admission, but cannot inspect or reopen its old command controls. Surface disposal invalidates the
identity immediately and retains any in-flight attachment until its returned native context is
cleaned up. Pending and visible entries share the existing bounded owner; no disposed-ID history
or new shared allocation supplies authority. Cleanup failures retain their actual resources.

The page allocates the shared buffers of each connection and counts them in its ledger. They are
freed, and leave the ledger, as soon as the connection ends. No guest holds any of these buffers,
the fence or the join proof.
