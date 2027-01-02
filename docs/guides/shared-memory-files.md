# File sharing limits

Programs share the bytes of a file with `mmap(MAP_SHARED)`. Take the kernel and Waffle's C library
in [versions that belong together](../reference/compatibility.md#version-matrix).

A producer can draw into a writable mapping while another process reads the
file with `pread` or a read-only mapping. Each process that maps the file
needs shared Wasm memory, even if it never starts a thread.

## When a file can't be shared

Two kinds of mappings can't be shared: all those of a process with private linear
memory, and those of files in a [folder of the computer](node-host.md#use-a-linux-directory).
There `MAP_SHARED` does less than on Linux:

- A mapping that only reads is a copy of the file from the time of the call. What others
  write later doesn't show in it, so `msync` with `MS_INVALIDATE` fails with `ENOTSUP`.
  Map the file again to see new bytes.
- A writable mapping fails with `ENOTSUP`, and so does `mprotect` when it should make
  such a copy writable. In a program with shared memory, a writable mapping of a file in
  a folder of the computer gives `EACCES` if the file isn't open for writing. Use `pwrite`
  to change the file.
- `MAP_SHARED | MAP_ANON` in a process with private memory is private too. After a
  `fork`, parent and child don't see each other's stores.

## What a mapping costs

- A writable mapping takes twice its size in the program's memory: the copy that the program
  uses, and a second one that shows what has changed. This is also true for
  `MAP_SHARED | MAP_ANON`, where the kernel's file comes on top. With a maximum of 1 GiB,
  a mapping of 600 MiB fails with `ENOMEM`.
- All processes together can map about 512 files at the same time. The kernel has 1,024 rows for files and their
  mapped parts, and a newly mapped file takes two. The next `mmap` fails with `ENOMEM`.
- A mapping needs memory for every part of the file that it touches, in the length in which a process
  first mapped that part. If one process has mapped 1 GiB in one piece, another one that maps its
  first 64 KiB needs 1 GiB too, or gets `ENOMEM`. Map large files in pieces when other processes need
  only some of them.

## Build a client

Use the `wasm32-wasip1-threads` sysroot for its atomics support. Compile with
`-matomics -mbulk-memory` and link with `waffle-process.o`,
`-lwasi-emulated-mman` and an imported shared `env.memory` with a maximum.
Add `-pthread` for a client that starts threads. The
[Wayland SDK](../sdk/wayland.md) shows both link configurations.

If a client uses atomic instructions, mutexes or semaphores in a mapping, or maps large files, also
reserve space for [store notes](../host-abi.md#store-notes-for-shared-mappings) when linking.
Without them an atomic instruction changes only the process's own copy, so two processes can take
the same mutex at once. Notes also tell the kernel where the client has written. Without them it
compares the whole mapping each time. For example, with a 1 MiB stack, use
`-Wl,--stack-first,-z,stack-size=1048576,--global-base=4194304` and prepare the
linked Wasm with `loadWafflifyPreparation({ storeNotes: 1048576 })`.
Keep the receipt with the prepared program.

## Choose how readers find the file

- `memfd_create("frame", MFD_CLOEXEC | MFD_ALLOW_SEALING)` creates an
  anonymous file. The name is a label of at most 249 UTF-8 bytes.
  `MFD_CLOEXEC` closes the descriptor on exec. Pass it to another process
  with [`SCM_RIGHTS`](../unix-sockets.md).
- `shm_open("/frame", O_CREAT | O_EXCL | O_RDWR, 0600)` creates a named
  file under `/dev/shm`. Call `shm_unlink("/frame")` when new readers no
  longer need the name. Existing handles keep the file alive.

## Make one page visible

Define `_GNU_SOURCE` and `_WASI_EMULATED_MMAN` before the headers.
This fragment uses `<sys/mman.h>`, `<unistd.h>`
and `<fcntl.h>`. It assumes a read/write descriptor and a caller that closes
it on success or failure.

```c
int publish(int fd) {
    enum { page = 65536 };
    if (ftruncate(fd, page) < 0) return -1;
    unsigned char *data = mmap(NULL, page, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (data == MAP_FAILED) return -1;
    data[0] = 42;
    return munmap(data, page);
}
```

Use a nonnegative file offset aligned to 64 KiB and a positive length.
Libc rounds the length up to 64 KiB pages. The mapping does not extend the
file. Open the file for reading, or for both reading and writing if the
mapping needs write access.

Each guest has a copy of the mapped bytes. A writable copy also needs a
second buffer to track changes. A `pread` can see a store before `munmap`.
To hand off a complete frame, signal the reader through a pipe after drawing
and wait for its reply before reusing the buffer. Plain stores alone do not
guarantee immediate visibility in a different copy, even in the same process.
The other copy sees them after both sides have made a call. In clients with
store notes, a barrier or an atomic instruction on mapped memory does the same.

Mappings of the same range with the same access in one process can share a
copy, and then they have the same address.

The thread id in the C library is [local to the program](../host-abi.md#threaded-program-imports).
A recursive or error-checking mutex with `PTHREAD_PROCESS_SHARED` can
therefore take an owner in another process for the caller. Use a normal
mutex or a semaphore between processes, and prepare each of them with store
notes.

To grow a buffer, extend the file with `ftruncate`, then call `mremap` on the
whole mapping with `MREMAP_MAYMOVE`. Use the returned address on success.
A failed remap leaves the old mapping intact. Closing the descriptor does
not prevent a later remap or a permitted change of protection. A protection
change affects all aliases that share the same allocation.

## Seal a memfd

Read the mask with `fcntl(fd, F_GET_SEALS)`. Add bits with
`fcntl(fd, F_ADD_SEALS, mask)`. Without `MFD_ALLOW_SEALING` the file
starts with `F_SEAL_SEAL` already set.

| Seal                  | Effect                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `F_SEAL_SHRINK`       | Prevents shortening the file.                                                                                                                    |
| `F_SEAL_GROW`         | Prevents writes or truncates that extend it.                                                                                                     |
| `F_SEAL_WRITE`        | Blocks writes and new writable mappings. Adding it fails with `EBUSY` while a mapping has the right to write, even if it is currently read-only. |
| `F_SEAL_FUTURE_WRITE` | Blocks writes and new writable mappings. Existing writable mappings keep their access.                                                           |
| `F_SEAL_SEAL`         | Prevents further seal changes. Add it last or together with all remaining bits.                                                                  |

## Sync and advice

Use `msync(address, length, MS_SYNC)` to exchange changes and flush the
covered parts of a shared file. Align the address to 64 KiB. Combining
`MS_SYNC` with `MS_ASYNC` fails with `EINVAL`.

`madvise` accepts `MADV_NORMAL`, `MADV_RANDOM`, `MADV_SEQUENTIAL` and
`MADV_WILLNEED` as hints. `MADV_DONTNEED` zeroes private anonymous pages.
`posix_madvise` leaves `errno` alone and returns the error number directly.
Its `POSIX_MADV_DONTNEED` preserves the bytes. See the
[libc mapping test](../../packages/waffle/tests/fixtures/libc-mmap-shared.c)
for the grow, seal and advice checks.

## Read changed rectangles

The page can copy parts of an image out of a file, also while programs have it
mapped. Any regular file works. This one is 64 KiB long, as in
[Make one page visible](#make-one-page-visible), which is an image of 128 × 128
pixels with four bytes each.

```ts
const files = runtime.filesystem
const handle = await files.openReadFileHandle("/dev/shm/frame")
try {
  const pixels = await files.readRects({
    handle,
    offset: 0,
    width: 128,
    height: 128,
    stride: 128 * 4,
    bytesPerPixel: 4,
    rects: [{ x: 16, y: 8, width: 64, height: 32 }],
  })
  console.log(pixels.byteLength) // 8192
} finally {
  await files.closeReadFileHandle(handle)
}
```

`readRects` answers one `ArrayBuffer` with the rows of all rectangles, one
rectangle behind the other and without gaps. The image has to be inside the
file. As with `pread`, let the program finish the frame before you read it.

One call takes up to 1,024 rectangles, 64 MiB and 65,536 separate runs of bytes.
Each row of a rectangle is a run. A rectangle whose rows take the whole stride is
only one. More bytes or runs than that fail with `ERANGE`, and more rectangles
with `EINVAL`.

The handle keeps the file open, also when its name is gone. `createReadRectsPort()`
gives a port for another Worker. Wrap it there in `new VfsReadRectsClient(port)`,
which has the same `readRects`. A [local service](../unix-sockets.md#files-and-pipes)
gets a handle for a file that a program has sent with `retainReadFileHandle`.

If the page already has the pixels,
[send a frame](display-and-gpu.md) with `presentShm`.
