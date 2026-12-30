export interface FiveCalls {
  /** `runtime_fs.path_open_mode`. The descriptor goes to `out`. `open` and `stat` answer `BLOCK` when they have to be made again after a wait. */
  open(
    dirfd: number,
    dirflags: number,
    path: number,
    length: number,
    oflags: number,
    rights: number,
    fdflags: number,
    mode: number,
    out: number,
  ): number
  /** `runtime_proc.fd_dup`. */
  dup(fd: number, target: number, flags: number): number
  /** `fd_close`. */
  close(fd: number): number
  /** `runtime_fs.path_filestat_ext`. */
  stat(
    dirfd: number,
    flags: number,
    path: number,
    length: number,
    out: number,
    size: number,
  ): number
  /** `runtime_proc.signal_mask`. `set` and `old` are addresses of 64-bit masks, or 0. It may answer `GONE`. */
  mask(how: number, set: number, old: number): number
  /** `mask` where that is all there is to it: no handler is due and the process lives on. Otherwise it does nothing and answers `SLOW`. */
  quickMask(how: number, set: number, old: number): number
}

/** Argument types, see `gate.ts`. Of the rights only the low half says something, and what a directory hands on nothing. */
export const SIGNATURES = {
  open: "iiiiinxiii",
  dup: "iii",
  close: "i",
  stat: "iiiiii",
  mask: "iii",
} as const satisfies Record<Exclude<keyof FiveCalls, "quickMask">, string>

export const FOLLOW = 1

export const STAT_BYTES = 96

export const MASK_BYTES = 8

/** `signal_mask` was called by libc itself, which does not want handlers to run in it. */
export const NO_DISPATCH = 0x100

export enum DupFlag {
  CLOEXEC = 1,
  /** `target` itself, as `dup2`. Otherwise the first free one from there on. */
  EXACT = 2,
}

/** Bits of the word that says which fields of the longer record hold something. */
export enum StatHas {
  MODE = 1,
  OWNER = 2,
  BLOCKS = 4,
  FIFO = 8,
  RDEV = 16,
}
/** The devices, and what `stat` says of files that are in no volume. */
export enum Device {
  NULL = 0x103,
  ZERO = 0x105,
  FULL = 0x107,
  RANDOM = 0x108,
  URANDOM = 0x109,
  TTY = 0x500,
}

/** What `st_dev` says. Numbers of files and of pipes have nothing to do with each other, and programs compare them. */
export enum FileSystem {
  PIPES = 1,
  TERMINALS = 2,
  /** Sockets and whatever else has no file. */
  OTHERS = 3,
  /** The first volume of the store. The other volumes follow it. */
  FILES = 4,
}
