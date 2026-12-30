/**
 * The file calls every option answers. Synchronous, never blocks, and errors are negative errnos.
 * Names are "binary strings": one char per byte, so any byte sequence is a lossless key.
 */
export const Errno = {
  ACCES: 2,
  AGAIN: 6,
  BADF: 8,
  BUSY: 10,
  EXIST: 20,
  FBIG: 22,
  INVAL: 28,
  IO: 29,
  ISDIR: 31,
  LOOP: 32,
  NAMETOOLONG: 37,
  NFILE: 41,
  NOENT: 44,
  NOMEM: 48,
  NOSPC: 51,
  NOSYS: 52,
  NOTDIR: 54,
  NOTEMPTY: 55,
  NOTSUP: 58,
  NXIO: 60,
  PERM: 63,
  XDEV: 75,
} as const

/** WASI preview 1 file types. */
export const FileType = {
  UNKNOWN: 0,
  FIFO: 1,
  CHAR: 2,
  DIR: 3,
  FILE: 4,
  SOCKET: 6,
  LINK: 7,
} as const

export enum OpenFlag {
  CREAT = 1,
  DIRECTORY = 2,
  EXCL = 4,
  TRUNC = 8,
  WRITE = 32,
  PATH = 128,
  APPEND = 256,
  NOFOLLOW = 512,
  READ = 1024,

  /** Nobody who watches the file is told that it is opened and closed. */
  QUIET = 2048,
}

export interface Stat {
  /** The file's number, for programs. */
  ino: number
  /** Where the store has it now. Calls take this for a directory to start at, as long as it is open or known to stay. */
  row: number
  /** The number of its volume, 0 for the disk. */
  volume: number
  type: number
  mode: number
  uid: number
  gid: number
  /** Of a device, its number. Of a file, 1 when its contents are not in the store, and then `source` says what they are. */
  aux: number
  /** A SHA-256, its bytes in their order. Only right when `aux` says so. */
  readonly source: Int32Array
  nlink: number
  size: number
  /** Two words for each `Time`, as in `time.ts`. */
  readonly times: Int32Array
}

/** Where they are in `Stat.times`. */
export enum Time {
  ACCESSED = 0,
  MODIFIED = 2,
  /** No two changes in a volume have the same one, so this is also the version of a file's metadata. */
  CHANGED = 4,
  /** When the contents changed last, which no program can set: the version of the contents. 0 for a directory. */
  CONTENTS = 6,
  WORDS = 8,
}

export const SOURCE_WORDS = 8

export const newStat = (): Stat => ({
  ino: 0,
  row: 0,
  volume: 0,
  type: 0,
  mode: 0,
  uid: 0,
  gid: 0,
  aux: 0,
  source: new Int32Array(SOURCE_WORDS),
  nlink: 0,
  size: 0,
  times: new Int32Array(Time.WORDS),
})

export const ROOT_INO = 1

/** The path has led to a directory that is no part of the tables, and goes on as `Lookup.outside` says. Never an errno. */
export const OUTSIDE = -100_006

/** Permission bits of one of owner, group and others. */
export enum May {
  /** To look up names in a directory, or to start a program. */
  SEARCH = 1,
  WRITE = 2,
  READ = 4,
}
