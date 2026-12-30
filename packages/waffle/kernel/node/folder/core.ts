/**
 * What the folder and the kernel's core say to each other. The core has descriptors, flags and locks, and knows where the folder is
 * mounted. What is in there, and how far a program has read, only the folder knows. Each of the kernel's two cores has its own `Core`.
 */
import { FdFlag, Access, FT_DIR } from "../../abi/wire.ts"
import { FILE_ACCESS, FILE_PATH_ONLY } from "../../tables/layout.ts"
import type { Caller } from "./rights.ts"

/** So many links of one path are followed, whether they are in the folder or in the kernel's own files. */
export const MOST_LINKS = 40

/** Who makes a call in the folder, and what the kernel has in its place. */
export interface Where {
  /** The process or thread that makes the call. */
  readonly slot: number
  readonly caller: Caller
  /** What the process takes from the modes of new files. */
  readonly umask: number
  /** The kernel's directory that stands for the folder. */
  readonly directory: number
  /** The number that programs see as the device of the folder. */
  readonly device: number
}
/** Where a path comes into the folder. */
export class Arrived {
  constructor(
    readonly where: Where,
    /** The ticket of the open file in the folder where the path begins, or `NO_TICKET` when it came in at the folder itself. */
    readonly from: number,
    /** What is left of its text. */
    readonly rest: string,
  ) {}
}
/** A file of the folder that a program has open. */
export interface Held {
  /** By which `OpenFiles` knows it. */
  readonly ticket: number
  /** As Preview 1 counts them. */
  readonly type: number
  /** How it was opened, as the kernel notes it. */
  readonly flags: number
}
/** What a program gets when a file is opened for it. */
export interface Wanted extends Pick<Held, "type" | "flags"> {
  readonly closesWithExec: boolean
}
/** What the kernel has for a file that is about to be opened. */
export interface Reserved {
  readonly fd: number
  /** The row of the open file. */
  readonly file: number
}

/** All of these answer a negative errno when it can't be. The computer is called before or after them, never meanwhile. */
export interface Core {
  /** Makes a call of the kernel with a path, and answers what that does, or where the path has come into the folder. */
  follow<Result>(slot: number, ask: () => Result | number): Result | Arrived | number
  /** The path of the directory that stands for the folder. */
  pathOf(where: Pick<Where, "slot" | "directory">): string | number
  /**
   * Gives the process a descriptor for a file that isn't open yet. So a program that can have no more of them makes no new file and
   * empties none. Until `opened`, only `close` does anything with it.
   */
  reserve(where: Where, ticket: number, wanted: Wanted): Reserved | number
  /** The computer has opened it, and locks know it by this number. Another thread can have closed it by now. */
  opened(slot: number, file: number, ticket: number, number: number): void
  /** Nothing was opened after all. Another thread can have something else behind that descriptor by now. */
  takeBack(slot: number, fd: number, ticket: number): void
  /** From now on the process works in this directory. */
  workIn(where: Where, ticket: number): number
  /** The call of the thread keeps this file for the program that it starts. */
  keep(where: Pick<Where, "slot" | "directory">, ticket: number): number
  /** The file in this row of the kernel, when it is one of the folder. */
  heldIn(file: number): (Pick<Held, "ticket"> & Pick<Where, "directory">) | undefined
}

const has = ({ flags }: Pick<Held, "flags">, flag: number): boolean => (flags & flag) !== 0
export const isDirectory = ({ type }: Held): boolean => type === FT_DIR
export const isPathOnly = (held: Held): boolean => has(held, FILE_PATH_ONLY)
export const isAppending = (held: Held): boolean => has(held, FdFlag.APPEND)
export const isWritten = (held: Held): boolean => has(held, Access.WRITE << FILE_ACCESS)
