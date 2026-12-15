import {
  RIGHT_FD_ADVISE,
  RIGHT_FD_ALLOCATE,
  RIGHT_FD_DATASYNC,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_FD_FILESTAT_SET_TIMES,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_SYNC,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../rights.js"

/** `runtime_fs.memfd_create` flag bits (matching `wasi-libc` `<sys/mman.h>`). */
export const MemfdFlag = Object.freeze({
  CLOEXEC: 0x0001,
  ALLOW_SEALING: 0x0002,
  HUGETLB: 0x0004,
  NOEXEC_SEAL: 0x0008,
  EXEC: 0x0010,
} as const)

/** All valid flag bits accepted by `runtime_fs.memfd_create`. */
export const MEMFD_KNOWN_FLAGS =
  MemfdFlag.CLOEXEC |
  MemfdFlag.ALLOW_SEALING |
  MemfdFlag.HUGETLB |
  MemfdFlag.NOEXEC_SEAL |
  MemfdFlag.EXEC

/** Maximum byte length of a `memfd_create` name (matching Linux `NAME_MAX - 6`). */
export const MEMFD_NAME_MAX = 249

/** `runtime_fs.fd_get_seals` / `runtime_fs.fd_add_seals` seal bitmask (matching Linux `F_SEAL_*`). */
export const FileSeal = Object.freeze({
  SEAL: 0x0001,
  SHRINK: 0x0002,
  GROW: 0x0004,
  WRITE: 0x0008,
  FUTURE_WRITE: 0x0010,
  EXEC: 0x0020,
} as const)

/** All valid seal bits accepted by `runtime_fs.fd_add_seals`. */
export const FILE_SEAL_ALL =
  FileSeal.SEAL |
  FileSeal.SHRINK |
  FileSeal.GROW |
  FileSeal.WRITE |
  FileSeal.FUTURE_WRITE |
  FileSeal.EXEC

/** Alignment and granularity for `runtime_fs.mmap_shared_attach` (one Wasm page). */
export const MMAP_SHARED_PAGE_BYTES = 65_536
export const MMAP_SHARED_PAGE_MASK = MMAP_SHARED_PAGE_BYTES - 1

/** Full regular-file WASI rights granted to a freshly created writable memfd descriptor. */
export const MEMFD_WASI_RIGHTS =
  RIGHT_FD_DATASYNC |
  RIGHT_FD_READ |
  RIGHT_FD_SEEK |
  RIGHT_FD_FDSTAT_SET_FLAGS |
  RIGHT_FD_SYNC |
  RIGHT_FD_TELL |
  RIGHT_FD_WRITE |
  RIGHT_FD_ADVISE |
  RIGHT_FD_ALLOCATE |
  RIGHT_FD_FILESTAT_GET |
  RIGHT_FD_FILESTAT_SET_SIZE |
  RIGHT_FD_FILESTAT_SET_TIMES |
  RIGHT_POLL_FD_READWRITE |
  RIGHT_FD_FILESTAT_SET_MODE
