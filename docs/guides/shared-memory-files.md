# Share file bytes with a guest

This guide describes the development build. It requires matching versions of
the kernel and Waffle's C library that implement
[`runtime_fs.mmap_shared`](../host-abi.md#shared-mappings).

A producer can draw into a writable mapping while another process reads the
file with `pread` or a read-only mapping. Each process that maps the file
needs shared Wasm memory, even if it never starts a thread. A process with
private linear memory gets `ENOTSUP` for `MAP_SHARED`.

## Build a client

Use the `wasm32-wasip1-threads` sysroot for its atomics support. Compile with
`-matomics -mbulk-memory` and link with `waffle-process.o`,
`-lwasi-emulated-mman` and an imported shared `env.memory` with a maximum.
Add `-pthread` for a client that starts threads. The
[Wayland SDK](../sdk/wayland.md) shows both link configurations.

Reserve space for [store notes](../host-abi.md#store-notes-for-shared-mappings)
when linking the client. For example, with a 1 MiB stack, use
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

This example requires a host that implements `readRects` and file handles.
For a 128 by 128 image at `/dev/shm/frame`, it returns the top left 16 by 16 pixels.

```ts
import { VfsReadRectsClient } from "@waffle-os/runtime"

const fs = runtime.filesystem
const client = new VfsReadRectsClient(await fs.createReadRectsPort())
try {
  const handle = await fs.openReadFileHandle("/dev/shm/frame")
  try {
    const pixels = await client.readRects({
      handle,
      offset: 0,
      width: 128,
      height: 128,
      stride: 512,
      bytesPerPixel: 4,
      rects: [{ x: 0, y: 0, width: 16, height: 16 }],
    })
    console.log(pixels.byteLength)
  } finally {
    await fs.closeReadFileHandle(handle)
  }
} finally {
  client.close()
}
```

Use `fs.readRects` directly on the page or transfer the port to a trusted
Worker and construct the client there. The `ArrayBuffer` packs rows in
request order without source padding. Each request accepts at most 1024
rectangles and returns at most 64 MiB. Closing the port and releasing the
file handle are separate operations.
