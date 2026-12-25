import type { Layout, PageLoader, StoreStat } from "../kernel/core.ts"

/**
 * What the programs of these tests do with files, and who answers when they need the disk. Handles are above 0 and errors below.
 * The disk is in the same thread, so whoever waits for it lets it work.
 */
export interface Programs {
  /** The tables that all of them share. */
  readonly memory: SharedArrayBuffer
  readonly at: Layout
  /** The words of the store in them. */
  readonly w: Int32Array

  open(dir: number, path: string, flags: number, mode: number): number
  close(handle: number): number
  read(handle: number, into: Uint8Array, position: number): number
  write(handle: number, from: Uint8Array, position: number): number
  truncate(handle: number, size: number): number
  size(handle: number): number
  /** The file's row in the tables. */
  inoOf(handle: number): number
  fstat(handle: number, out: StoreStat): number
  utimes(handle: number, atime: bigint | undefined, mtime: bigint | undefined): number
  /** Goes on behind `cookie`. `sink` says whether it wants more. */
  readdir(
    handle: number,
    cookie: number,
    sink: (name: string, ino: number, type: number, cookie: number) => boolean,
  ): number

  stat(dir: number, path: string, follow: boolean, out: StoreStat): number
  readlink(dir: number, path: string): string | number
  mkdir(dir: number, path: string, mode: number): number
  rmdir(dir: number, path: string): number
  unlink(dir: number, path: string): number
  link(fromDir: number, from: string, toDir: number, to: string): number
  symlink(target: string, dir: number, path: string): number
  rename(fromDir: number, from: string, toDir: number, to: string): number
  chmod(dir: number, path: string, mode: number): number
  chown(dir: number, path: string, uid: number, gid: number): number

  sync(): number
  /** The disk has to save all that was done until now. What it gives is for `waitSync`. */
  askSync(): number
  waitSync(ticket: number): number

  /** Runs when one of them waits for a save, also for the room that it makes. */
  onSync: () => number
  /** Brings what one of them needs from the disk. */
  loader: PageLoader | undefined
}
