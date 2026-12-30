import type { Stat } from "../../../tables/files.ts"
export const LockKind = { SHARED: 1, EXCLUSIVE: 2, UNLOCK: 8 } as const


/** Receives directory entries. Returns false when it is full: that entry is offered again. */
export type DirSink = (name: string, ino: number, type: number, cookie: number) => boolean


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
  /** `Stat.row` of an open file, or -errno. */
  inoOf(handle: number): number
  readdir(handle: number, cookie: number, sink: DirSink): number
  mkdir(dir: number, path: string, mode: number): number
  unlink(dir: number, path: string): number
  rmdir(dir: number, path: string): number
  rename(fromDir: number, from: string, toDir: number, to: string): number
  link(fromDir: number, from: string, toDir: number, to: string): number
  symlink(target: string, dir: number, path: string): number
  readlink(dir: number, path: string): string | number
  /** Nanoseconds, or `TIME_NOW`. Undefined leaves a time as it is. */
  utimes(handle: number, atime: bigint | undefined, mtime: bigint | undefined): number
  chmod(dir: number, path: string, mode: number): number
  flock(handle: number, kind: number): number
  /** Everything that returned before this call is on disk when it answers 0. */
  sync(): number
}
