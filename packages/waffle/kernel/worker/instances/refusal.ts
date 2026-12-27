/** Why a program gets no instance, and whether it may get one later. */
import { ENOEXEC, ENOMEM } from "../../abi/wire.ts"
import { Errno } from "../../core.ts"
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"

/**
 * All programs together have as much as they may. `isForGood` when nobody can give up enough. An engine that has no memory left
 * throws a `RangeError` of its own.
 */
export class NoRoom extends RangeError {
  constructor(readonly isForGood: boolean) {
    super("the programs of this page have no memory left")
  }
}
/** Whether an engine has no memory left. It may have some once it has collected its garbage. */
export const isExhausted = (error: unknown): boolean =>
  !(error instanceof NoRoom) && isFailedAllocation(error)
/** Whether it may work once somebody has given up memory. */
export const mayPass = (error: unknown): boolean =>
  error instanceof NoRoom ? !error.isForGood : isFailedAllocation(error)

/** Why the browser doesn't take a program. A download that failed is a `TypeError`, and an import that nobody has a `LinkError`. */
export function reasonOf(error: unknown): number {
  const { CompileError, LinkError } = WebAssembly
  if (error instanceof CompileError || error instanceof LinkError) return ENOEXEC
  return error instanceof TypeError ? Errno.IO : ENOMEM
}
