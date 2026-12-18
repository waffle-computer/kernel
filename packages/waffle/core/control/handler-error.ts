// What a guest's signal handler threw, so the imports that run handlers can let it through. See
// docs/host-abi.md#errors-that-leave-a-signal-handler.
import { objectFreeze } from "../../proc/intrinsics/core.ts"
import { isStackExhaustion } from "./stack-exhaustion.js"

const NOTHING_THROWN: unknown = objectFreeze({})
/**
 * The error that is leaving a handler in this Worker now. An import forgets it when it starts and
 * when a handler returns, because identity alone does not tell an old error from a new one: two
 * equal strings are the same value, and Firefox reports every failed allocation with one string.
 */
let lastThrown: unknown = NOTHING_THROWN

/**
 * Called by every import that classifies what it catches, before it runs anything that can fail
 * with an errno, and after a handler returns, which means that the guest handled whatever was
 * thrown inside it.
 */
export function forgetHandlerError(): void {
  lastThrown = NOTHING_THROWN
}

/** Called where the host calls the guest's dispatcher, for whatever that call throws. */
export function recordHandlerError(error: unknown): void {
  lastThrown = error
}

/**
 * Whether `error` left a signal handler: a trap, a stack overflow, a guest exception such as
 * `siglongjmp`'s, an exit, or an error from an import the handler called. An import rethrows it
 * unchanged and never turns it into an errno. Identity decides, so nothing guest code does to the
 * error's class or prototype changes the answer.
 */
export function leftHandler(error: unknown): boolean {
  return error === lastThrown
}

/**
 * Whether an import must rethrow `error` instead of answering with an errno: it left a signal
 * handler, or the guest's stack ran out. Linux ends a program for either, and never fails the call.
 */
export function leavesImport(error: unknown): boolean {
  return leftHandler(error) || isStackExhaustion(error)
}
