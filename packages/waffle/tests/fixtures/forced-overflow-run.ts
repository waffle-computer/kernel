// Run in a process of its own: prints which brand checks let a stack overflow out of their native
// call. The call fails with a real overflow, so it does not matter where the stack would end.
import { fileURLToPath } from "node:url"
import { mock } from "bun:test"
import * as core from "../../proc/intrinsics/core.js"
import { engineOverflow } from "./stack-depths.js"

const { reflectApply } = core
const overflow = engineOverflow()
/** The native call that is given this value runs out of stack. */
const victim = {}

const overflowingApply: typeof Reflect.apply = (
  target: Function,
  receiver: unknown,
  args: ArrayLike<unknown>,
) => {
  if (receiver === victim) throw overflow
  return reflectApply(target, receiver, args)
}
await mock.module(fileURLToPath(new URL("../../proc/intrinsics/core.ts", import.meta.url)), () => ({
  ...core,
  reflectApply: overflowingApply,
}))
const { arrayBufferLength, isSharedArrayBuffer } = await import("../../proc/intrinsics/host.js")

function letsOut(check: (value: unknown) => unknown): boolean {
  try {
    check(victim)
  } catch (error) {
    return error === overflow
  }
  return false
}

console.log(
  JSON.stringify({
    isSharedArrayBuffer: letsOut(isSharedArrayBuffer),
    arrayBufferLength: letsOut(arrayBufferLength),
  }),
)
