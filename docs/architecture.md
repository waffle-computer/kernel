# Kernel architecture

The page owns the runtime. It starts every Worker and ends it. The
[ownership map](architecture/owners.md) lists which modules can import each
implementation. The [host ABI](host-abi.md#import-index) lists guest calls.

The kernel is being replaced. This page describes the new one, and [Status](status.md) says which
calls of the public interface it answers already.

## Who does what

The kernel has no Worker of its own. Its tables (processes, open files, pipes, terminals, sockets)
and the file store lie in shared memory. Every Worker that runs programs works on them directly,
under one lock, so most system calls send no message.

| Part             | Work                                                                              | Entry in `packages/waffle/`         |
| ---------------- | --------------------------------------------------------------------------------- | ----------------------------------- |
| Page             | Makes the shared memory, starts the first Workers at once and others when wanted  | `kernel/page/`, `runtime.ts`        |
| Program Workers  | Compile, start and run programs, and answer their system calls                    | `kernel/worker/worker.ts`           |
| Lane Worker      | Answers the system calls of programs that run JavaScript in their Worker's realm  | `kernel/lane/worker.ts`             |
| Disk Worker      | The only one that touches OPFS. Without storage, it keeps the files in its memory | `kernel/page/disk-worker.ts`        |
| Admission Worker | Checks and rewrites large programs, so that no program waits for it               | `kernel/worker/admission/worker.ts` |
| Core             | The tables, the file store in memory, and the calls that work on both             | `kernel/core.ts`                    |
| Volume           | The file format on disk: a log, a tree of files, and a map of the space in use    | `store/disk/`                       |
| Display service  | Presents shared pixels and replays WebGPU commands                                | `browser/display/`, `browser/gpu/`  |

All other code reaches the core only through `kernel/core.ts` and `kernel/core-install.ts`.
`kernel/abi/imports.ts` holds the imports a program can call. One that isn't built yet answers
`ENOSYS`.

## How a program waits

Programs share Workers. One that has to wait suspends its stack through JavaScript Promise
Integration, and its Worker runs another one meanwhile.

A program that runs JavaScript in its Worker's own realm could change whatever that Worker can
reach. So it gets a Worker of its own, without the kernel's memory. It has two small buffers that no
other process has, and the lane Worker reads its calls from them.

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
with a saved workspace writes the hashes down in the site's IndexedDB (`kernel/page/remembered.ts`), and the
next one puts them into its table. Only programs of the system image and of receipts get there, never what is
in a file, and programs can't reach the browser's databases. A row counts only for the revision of
Wafflify and the format that the page itself runs. There are at most 512, and the one that no page has
vouched for longest goes first. The page's own programs never lack a number because of them: when the
table is full, one of its own takes the place of a hash that nobody has looked for yet. A clear of the site's data takes them away together with the workspace.
The page starts without waiting for the database. A Worker that finds an unknown program in the first
moments waits for the answer, for one second at most.

Any other program is checked first and gets its checks in the page. It can't fork or have threads.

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

Beside a saved volume, files in `/tmp` lie in the shared pages as long as there is room. After that
the disk Worker keeps the contents that nobody has used lately in its own memory.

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
and joining the service reader allocation and requesting termination. A missing acknowledgement
leaves shutdown pending, without a timeout or termination shortcut.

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

Reader quiescence does not prove that aliases or native memory have been reclaimed. Before
transferring a graphics-bearing launch, the broker binds its exact ticket to the original grant.
The ticket retains all that launch's control allocation charges conservatively. The original
allocation receipt is the sole charging route; receiving a different clone in an open adds no
charge. An allocation-only listener captures the old ticket independently of child/root maps and
ordinary message handlers, and survives Runtime disposal. The default unbounded path keeps each
original receipt holder as non-refundable debt. The bounded path retains its existing aggregate
consumed debt. Page-created original controls and known service exposures stay rooted through page
destruction. No guest connection contains the fence, ticket, retention token or join proof.
