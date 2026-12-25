/** What `fork` ends with when what the child needs can't be had. */
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { EIO, ENOEXEC, ENOMEM } from "../abi/wire.ts"

/** The page could not load the tool that makes the copies, and has told its owner why. */
export class NoForkTool extends Error {
  override readonly name = "NoForkTool"
  constructor(readonly errno: number) {
    super("the page has no tool for it")
  }
}
/**
 * Not `EAGAIN`, because then a shell would wait and fork again for a file that may not exist. An engine without memory
 * throws what `isFailedAllocation` knows, or an `InternalError`.
 */
export function forkErrno(error: unknown): number {
  if (error instanceof NoForkTool) return error.errno
  const isMemory = isFailedAllocation(error) || (error as Error)?.name === "InternalError"
  return isMemory ? ENOMEM : EIO
}

/** Why the browser doesn't take a program. A download that failed is a `TypeError`, and an import that nobody has a `LinkError`. */
export function startErrno(error: unknown): number {
  const { CompileError, LinkError } = WebAssembly
  if (error instanceof CompileError || error instanceof LinkError) return ENOEXEC
  return error instanceof TypeError ? EIO : ENOMEM
}
