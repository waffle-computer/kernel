/** Rows in the kernel's tables for files that programs have open in the folder. All of this happens inside of a change. */
import { Access, ENFILE, ENOENT, FdFlag, FT_DIR } from "../../abi/wire.ts"
import {
  type CombinedCalls,
  F,
  FILE_ACCESS,
  FILE_BASE,
  FILE_PATH_ONLY,
  type Kernel,
  Kind,
  OpenFlag,
  P,
} from "../../core.ts"
import { FolderFile } from "../../core/shared-numbers.ts"
import type { Caller } from "./rights.ts"
import { NO_NUMBER } from "./table.ts"

export const KIND: number = Kind.FOLDER

/**
 * A handle on the kernel's directory that stands for the folder, as long as the next free row of `slot` is in use. So nobody can
 * unmount the folder meanwhile.
 */
export function handleFor(
  { files, kernel }: CombinedCalls,
  slot: number,
  directory: number,
): number {
  if (!files.paths.isOutside(directory)) return -ENOENT
  const file = kernel.freeFile(slot)
  if (file < 0) return -ENFILE
  return files.newHandle(directory, OpenFlag.DIRECTORY | OpenFlag.PATH, file + 1) || -ENFILE
}
/** Which file of the folder has a row. */
interface Noted {
  readonly ticket: number
  readonly type: number
  /** By which locks know the file. Nothing as long as the computer has not opened it. */
  readonly number?: number
}
/** Says that of this row. */
export function note(
  { kernel }: Pick<CombinedCalls, "kernel">,
  file: number,
  { ticket, type, number = NO_NUMBER }: Noted,
): void {
  const row = FILE_BASE + file * F.WORDS
  kernel.set(row + F.Aux, ticket)
  kernel.set(row + F.Own, type | (number << FolderFile.NUMBER_SHIFT))
  kernel.set(row + F.Kind, KIND)
}
/** The computer has opened the file in this row, unless another thread has closed it by now. */
export function noteNumber(
  { kernel }: Pick<CombinedCalls, "kernel">,
  file: number,
  ticket: number,
  number: number,
): void {
  kernel.update(() => {
    const isOurs = kernel.fileWord(file, F.Kind) === KIND && kernel.fileWord(file, F.Aux) === ticket
    if (isOurs && !isUntold(kernel, file))
      note({ kernel }, file, { ticket, type: typeIn(kernel, file), number })
  })
}
/**
 * The number by which locks know the file in this row, or 0. The core in Rust gives this number to what isn't in the store, see
 * `LockPlace` in `ground/src/tables/locks.rs`, and both have the same table of locks.
 */
export function lockOf(kernel: Kernel, file: number): number {
  const number = kernel.fileWord(file, F.Own) >>> FolderFile.NUMBER_SHIFT
  return number === NO_NUMBER ? 0 : ~((KIND << LOCK_KIND_SHIFT) | number)
}
const LOCK_KIND_SHIFT = 24
/**
 * Nobody has the file in this row of the folder any more, and the host has not heard so. Only the core in Rust leaves such a row. The one
 * in TypeScript tells the host while it closes the file, and still needs what the row says of it.
 */
export const isUntold = (kernel: Kernel, file: number): boolean =>
  kernel.core !== undefined && kernel.fileWord(file, F.Refs) === 0
/** The kernel's handle on the directory that stands for the folder. Whoever has closed the file has given it back. */
export const handleOf = (kernel: Kernel, file: number): number =>
  isUntold(kernel, file) ? 0 : kernel.fileWord(file, F.Target)

export const callerOf = (kernel: Kernel, slot: number): Caller => ({
  uid: kernel.proc(slot, P.Uid),
  gid: kernel.proc(slot, P.Gid),
})

// How a program has such a file open

const hasFlag = (kernel: Kernel, file: number, flag: number): boolean =>
  (kernel.fileWord(file, F.Flags) & flag) !== 0
export const typeIn = (kernel: Kernel, file: number): number =>
  kernel.fileWord(file, F.Own) & FolderFile.TYPE
export const isDirectory = (kernel: Kernel, file: number): boolean =>
  typeIn(kernel, file) === FT_DIR
export const isPathOnly = (kernel: Kernel, file: number): boolean =>
  hasFlag(kernel, file, FILE_PATH_ONLY)
export const isAppending = (kernel: Kernel, file: number): boolean =>
  hasFlag(kernel, file, FdFlag.APPEND)
export const isWritten = (kernel: Kernel, file: number): boolean =>
  hasFlag(kernel, file, Access.WRITE << FILE_ACCESS)
