/** What `fork` ends with when what the child needs can't be had. */
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { EIO, ENOMEM } from "../abi/wire.ts"

/** The page could not load a file that forks need. If it should have been there, the page has told its owner why it isn't. */
export class NoForkFile extends Error {
  override readonly name = "NoForkFile"
  constructor(readonly errno: number) {
    super("the page has no file for it")
  }
}
/**
 * Not `EAGAIN`, because then a shell would wait and fork again for a file that may not exist. An engine without memory
 * throws what `isFailedAllocation` knows, or an `InternalError`.
 */
export function forkErrno(error: unknown): number {
  if (error instanceof NoForkFile) return error.errno
  const isMemory = isFailedAllocation(error) || (error as Error)?.name === "InternalError"
  return isMemory ? ENOMEM : EIO
}
