import { newTime, type Time } from "../../abi/time.ts"

/**
 * The file calls every option answers. Synchronous, never blocks, and errors are negative errnos.
 * Names are "binary strings": one char per byte, so any byte sequence is a lossless key.
 */
export const Errno = {
  ACCES: 2, AGAIN: 6, BADF: 8, BUSY: 10, EXIST: 20, FBIG: 22, INVAL: 28, IO: 29, ISDIR: 31, LOOP: 32, NAMETOOLONG: 37, NFILE: 41, NOENT: 44,
  NOSPC: 51, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55, NOTSUP: 58, PERM: 63,
} as const

/** WASI preview 1 file types. */
export const FileType = { UNKNOWN: 0, CHAR: 2, DIR: 3, FILE: 4, LINK: 7 } as const

export const OpenFlag = {
  CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8, WRITE: 32, PATH: 128, APPEND: 256, NOFOLLOW: 512, READ: 1024,
} as const

export const LockKind = { SHARED: 1, EXCLUSIVE: 2, UNLOCK: 8 } as const

export interface Stat {
  ino: number
  type: number
  mode: number
  uid: number
  gid: number
  /** What a store keeps beside a file: here a device number, or a program of the system image plus one. */
  aux: number
  nlink: number
  size: number
  atime: Time
  mtime: Time
  ctime: Time
  /** Which file it is, whatever its name and `ino`, and which contents it has. 0 from a store that does not count them. */
  born: number
  version: number
}

export const newStat = (): Stat => ({ ino: 0, type: 0, mode: 0, uid: 0, gid: 0, aux: 0, nlink: 0, size: 0, atime: newTime(), mtime: newTime(), ctime: newTime(), born: 0, version: 0 })

/** Receives directory entries. Returns false when it is full: that entry is offered again. */
export type DirSink = (name: string, ino: number, type: number, cookie: number) => boolean

export const ROOT_INO = 1

export interface Store {
  /** An open file description, or -errno. */
  open(dir: number, path: string, flags: number, mode: number): number
  close(handle: number): number
  read(handle: number, into: Uint8Array, position: number): number
  /** `position` -1 appends or writes at the end, decided with the write itself. */
  write(handle: number, from: Uint8Array, position: number): number
  size(handle: number): number
  truncate(handle: number, size: number): number
  stat(dir: number, path: string, follow: boolean, out: Stat): number
  fstat(handle: number, out: Stat): number
  inoOf(handle: number): number
  readdir(handle: number, cookie: number, sink: DirSink): number
  mkdir(dir: number, path: string, mode: number): number
  unlink(dir: number, path: string): number
  rmdir(dir: number, path: string): number
  rename(fromDir: number, from: string, toDir: number, to: string): number
  link(fromDir: number, from: string, toDir: number, to: string): number
  symlink(target: string, dir: number, path: string): number
  readlink(dir: number, path: string): string | number
  /** `undefined` leaves a time alone, and `NOW` is the time of the change. */
  utimes(handle: number, atime: Time | undefined, mtime: Time | undefined): number
  chmod(dir: number, path: string, mode: number): number
  flock(handle: number, kind: number): number
  /** Everything that returned before this call is on disk when it answers 0. */
  sync(): number
}
