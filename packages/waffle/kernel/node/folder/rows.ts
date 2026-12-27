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
import type { Caller } from "./rights.ts"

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
/** Says which file of the folder has this row, and of which type it is. */
export function note(
  { kernel }: CombinedCalls,
  file: number,
  { ticket, type }: { readonly ticket: number; readonly type: number },
): void {
  const row = FILE_BASE + file * F.WORDS
  kernel.set(row + F.Aux, ticket)
  kernel.set(row + F.Own, type)
  kernel.set(row + F.Kind, KIND)
}

export const callerOf = (kernel: Kernel, slot: number): Caller => ({
  uid: kernel.proc(slot, P.Uid),
  gid: kernel.proc(slot, P.Gid),
})

// How a program has such a file open

const hasFlag = (kernel: Kernel, file: number, flag: number): boolean =>
  (kernel.fileWord(file, F.Flags) & flag) !== 0
export const isDirectory = (kernel: Kernel, file: number): boolean =>
  kernel.fileWord(file, F.Own) === FT_DIR
export const isPathOnly = (kernel: Kernel, file: number): boolean =>
  hasFlag(kernel, file, FILE_PATH_ONLY)
export const isAppending = (kernel: Kernel, file: number): boolean =>
  hasFlag(kernel, file, FdFlag.APPEND)
export const isWritten = (kernel: Kernel, file: number): boolean =>
  hasFlag(kernel, file, Access.WRITE << FILE_ACCESS)
