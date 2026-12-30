/** What a program on the volume calls, whichever of the kernel's cores is behind it. */
import type { DiskParts } from "../../kernel/core.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import type { Stat } from "../../../kernel/tables/files.ts"

/** Where one volume is in memory. */
export interface Tables {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
}

/** The disk Worker, for a call that needs something from it. Both have one thread, so it can answer only while it sleeps. */
export interface Answering {
  /** Save everything now. Answers 0 or -errno, or `undefined` when that comes later. */
  save(): number | undefined
  /** Bring now what was asked for. False when that comes later. */
  serve(): boolean
}

/** An `fsync` that has begun. */
export interface Save {
  /** For `saved`. `undefined` when there is nothing to wait for. */
  readonly ticket: number | undefined
  /** What it answers then. */
  readonly result: number
}

/** Calls for files whose contents are not in the volume. */
interface LateCalls {
  /** A program of the system image. `hash` stands for its contents. */
  install(path: string, hash: Int32Array, size: number): number
  /** A new file whose contents come later. */
  pend(path: string, hash: Int32Array, size: number): number
  /** Bring them. Nothing happens when the file has them. */
  fill(handle: number, bytes: Uint8Array): number
}

/**
 * Each answers what it has found or made, or -errno. One that has to wait for the disk Worker answers `-AGAIN` and is made again
 * later, from its start.
 */
export interface Calls extends LateCalls {
  open(path: string, flags: number, mode: number): number
  close(handle: number): number
  /** Can bring fewer bytes than there are, and none only at the end. */
  read(handle: number, into: Uint8Array, at: number): number
  write(handle: number, from: Uint8Array, at: number): number
  truncate(handle: number, length: number): number
  /** All names in an open directory. */
  names(handle: number): string[] | number
  /** What a link says of itself, and not the file that it leads to. */
  stat(path: string, into: Stat): number
  readlink(path: string): string | number
  chmod(path: string, mode: number): number
  mkdir(path: string, mode: number): number
  rmdir(path: string): number
  unlink(path: string): number
  rename(from: string, to: string): number
  link(from: string, to: string): number
  symlink(target: string, path: string): number
  /** Whether a file that is empty already gets new times when it is opened to be emptied, as on Linux. */
  readonly renewsEmpty: boolean

  /** `fsync` */
  save(): Save
  /** How one ended that has begun. Only once the disk Worker has come to its ticket. */
  saved(ticket: number): number

  /** A call has ended because it waits for a page or a name. */
  readonly isWaiting: boolean
  /** The disk Worker has answered somebody. When it was the call that waits, `goOn` has to make that again. */
  answered(goOn: () => void): void
  /** Whether a call that takes several steps throws `Ended` after the first one. */
  endsAfterStep: boolean
}
/** The program is ended here, between two steps of a call. */
export class Ended extends Error {}

/** New tables, by one of the kernel's cores. */
export interface CoreTables extends Tables {
  /**
   * What the disk Worker does in them. Rust gives the lock back inside a call, so it says each time that others can have it. For
   * TypeScript, `SharedLock` does that.
   */
  diskParts(onUnlocked: () => void): DiskParts
  callsWith(disk: Answering): Calls
}
/** Makes them for a volume with a cache of so many pages. */
export type ProgramCore = (pages: number) => CoreTables
