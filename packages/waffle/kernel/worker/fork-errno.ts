/** What `fork` ends with when what the child needs can't be had. */
import { WafflifyMemoryError } from "../../interrupt/wafflify.ts"
import { WAFFLIFY_MAXIMUM_BYTES } from "../../memory/wafflify-limits.ts"
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { isStackExhaustion } from "../../proc/intrinsics/core.ts"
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
 * throws what `isFailedAllocation` knows, or an `InternalError`. The tool has an error of its own when its memory can't grow.
 */
export function forkErrno(error: unknown): number {
  if (error instanceof NoForkFile) return error.errno
  const isMemory =
    isFailedAllocation(error) ||
    error instanceof WafflifyMemoryError ||
    (error as Error)?.name === "InternalError"
  return isMemory ? ENOMEM : EIO
}
/**
 * Whether it may work once somebody has given up memory. A program can also be so large that the tool never gets enough for it. And an
 * engine whose own stack is full throws the same kinds of error, but nobody can give it more of that.
 */
export const mayForkLater = (error: unknown): boolean =>
  forkErrno(error) === ENOMEM &&
  !isStackExhaustion(error) &&
  !(error instanceof WafflifyMemoryError && error.memoryBytes > WAFFLIFY_MAXIMUM_BYTES)
