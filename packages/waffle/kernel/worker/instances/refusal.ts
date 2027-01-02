/** Why a program gets no instance, and whether it may get one later. */
import { ENOEXEC, ENOMEM } from "../../abi/wire.ts"
import { KernelError } from "../../tables/kernel-error.ts"
import { Errno } from "../../tables/layout.ts"
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"

/**
 * All programs together have as much as they may. `isForGood` when nobody can give up enough. An engine that has no memory left
 * throws a `RangeError` of its own.
 */
export class NoRoom extends RangeError {
  constructor(
    readonly isForGood: boolean,
    why = "the programs of this page have no memory left",
  ) {
    super(why)
  }
}
/** Another Worker has left a shared memory that will do, but this one can't use it before the page has told it of that. */
export class NotHeardYet extends NoRoom {
  constructor(why?: string) {
    super(false, why)
  }
}
/** Whether an engine has no memory left. It may have some once it has collected its garbage. */
export const isExhausted = (error: unknown): boolean =>
  !(error instanceof NoRoom) && isFailedAllocation(error)
/** Whether it may work once somebody has given up memory. */
export const mayPass = (error: unknown): boolean =>
  error instanceof NoRoom ? !error.isForGood : isFailedAllocation(error)

/** Whether an engine has none, or the programs or the page may have no more. */
export const hasNoMemory = (error: unknown): boolean =>
  error instanceof NoRoom || isExhausted(error)

/** WebKit reports exhaustion of executable memory as a CompileError, even for valid code. */
export const isCompilerOutOfMemory = (error: unknown): boolean =>
  (error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError) &&
  /out of (executable )?memory/i.test(error.message)

/**
 * Why a program can't start. The kernel has an error number of its own. From the browser a download that failed is a `TypeError`,
 * and an import that nobody has a `LinkError`.
 */
export function reasonOf(error: unknown): number {
  if (error instanceof KernelError) return error.errno
  if (isCompilerOutOfMemory(error)) return Errno.IO
  const { CompileError, LinkError } = WebAssembly
  if (error instanceof CompileError || error instanceof LinkError) return ENOEXEC
  return error instanceof TypeError ? Errno.IO : ENOMEM
}
