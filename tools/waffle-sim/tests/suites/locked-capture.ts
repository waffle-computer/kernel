/** A process in which one of the members can't be replaced. Says whether the limit from before came back. */
import { failureOf } from "../simulate.ts"
import { withoutFrames } from "../../stacks.ts"

Object.defineProperties(Error, { captureStackTrace: { configurable: false } })
const before = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")
const failure = await failureOf(withoutFrames(() => Promise.resolve()))
const after = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")
console.log(
  JSON.stringify({
    hasFailed: failure instanceof TypeError,
    isBack: Bun.deepEquals(after, before, true),
    hasFrames: new Error("later").stack!.includes(import.meta.path),
  }),
)
