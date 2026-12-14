# Share file bytes with a guest

A producer can draw into a writable mapping while a reader uses a file
descriptor to read the current bytes. Use a regular tmpfs file or a memfd.
The producer must import shared `env.memory` with a maximum, even if it
never starts a thread. The [Wayland SDK](../sdk/wayland.md) builds both
single-threaded and pthread commands this way.

## Choose how readers find the file

- `memfd_create("frame", MFD_CLOEXEC | MFD_ALLOW_SEALING)` creates an
  anonymous file. The name is a label of at most 249 UTF-8 bytes.
  `MFD_CLOEXEC` closes the descriptor on exec. Pass it to another process
  with [`SCM_RIGHTS`](../unix-sockets.md).
- `shm_open("/frame", O_CREAT | O_EXCL | O_RDWR, 0600)` creates a named
  file under `/dev/shm`. Call `shm_unlink("/frame")` when new readers no
  longer need the name. Existing handles keep the file alive.

## Make one page visible

Define `_GNU_SOURCE` and `_WASI_EMULATED_MMAN` before the headers and link
`-lwasi-emulated-mman`. This fragment uses `<sys/mman.h>`, `<unistd.h>`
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

A `pread` can see the store before `munmap`. Synchronize producer and
reader if the reader needs a complete frame. Unmapping the active extent
copies live bytes back into tmpfs. The file remains readable.

The file offset must be zero. The mapped address and length must both
be multiples of 64 KiB, and the length must be positive.
A second producer for the same file fails with `ENOTSUP`. To grow the
buffer, extend the file with `ftruncate` and map the larger length again
from the same producer. The new mapping preserves the old bytes and
zeroes newly extended space. Switch to the new pointer, then unmap the
old one. Both extents count against the tmpfs budget during the copy.
A failed replacement leaves the old mapping active.

## Seal a memfd

Read the mask with `fcntl(fd, F_GET_SEALS)`. Add bits with
`fcntl(fd, F_ADD_SEALS, mask)`. Without `MFD_ALLOW_SEALING` the file
starts with `F_SEAL_SEAL` already set.

| Seal | Effect |
| --- | --- |
| `F_SEAL_SHRINK` | Prevents shortening the file. |
| `F_SEAL_GROW` | Prevents writes or truncates that extend it. |
| `F_SEAL_WRITE` | Blocks writes, truncation and new writable mappings. Adding it while a writable mapping is active fails with `EBUSY`. |
| `F_SEAL_FUTURE_WRITE` | Blocks writes, truncation and new writable mappings while leaving the active mapping usable. |
| `F_SEAL_SEAL` | Prevents further seal changes. Add it last or together with all remaining bits. |

## Sync and advice

`msync(..., MS_SYNC)` on the live shared file fails with `ENOTSUP`.
Private anonymous memory accepts `MS_SYNC` or `MS_ASYNC` individually.
`madvise` accepts `MADV_NORMAL`, `MADV_RANDOM`, `MADV_SEQUENTIAL` and
`MADV_WILLNEED` as hints. `MADV_DONTNEED` zeroes private anonymous pages.
`posix_madvise` leaves `errno` alone and returns the error number directly.
Its `POSIX_MADV_DONTNEED` preserves the bytes. See the
[libc mapping test](../../packages/waffle/tests/fixtures/libc-mmap-shared.c)
for the grow, seal and advice checks.

## Read changed rectangles

The host can read only the changed pixels. For a 128 by 128 image at
`/dev/shm/frame`, this returns the top left 16 by 16 pixels.

```ts
import { VfsReadRectsClient } from "@waffle-os/runtime";

const fs = runtime.filesystem;
const client = new VfsReadRectsClient(await fs.createReadRectsPort());
try {
  const handle = await fs.openReadFileHandle("/dev/shm/frame");
  try {
    const pixels = await client.readRects({
      handle, offset: 0, width: 128, height: 128, stride: 512, bytesPerPixel: 4,
      rects: [{ x: 0, y: 0, width: 16, height: 16 }],
    });
    console.log(pixels.byteLength);
  } finally {
    await fs.closeReadFileHandle(handle);
  }
} finally {
  client.close();
}
```

Use `fs.readRects` directly on the page or transfer the port to a trusted
Worker and construct the client there. The `ArrayBuffer` packs rows in
request order without source padding. Each request accepts at most 1024
rectangles and returns at most 64 MiB. Closing the port and releasing the
file handle are separate operations.
