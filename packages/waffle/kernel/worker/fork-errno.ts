/** What `fork` ends with when what the child needs can't be had. */
import { EIO, ENOMEM } from "../abi/wire.ts"

/** The page could not load the tool that makes the copies, and has told its owner why. */
export class NoForkTool extends Error {
  override readonly name = "NoForkTool"
  constructor(readonly errno: number) {
    super("the page has no tool for it")
  }
}
/**
 * Not `EAGAIN`, because then a shell would wait and fork again for a file that may not exist. An engine without memory
 * throws one of two.
 */
export function forkErrno(error: unknown): number {
  if (error instanceof NoForkTool) return error.errno
  const isMemory = error instanceof RangeError || (error as Error)?.name === "InternalError"
  return isMemory ? ENOMEM : EIO
}
