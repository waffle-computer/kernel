// What a guest's signal handler threw, so the imports that run handlers can let it through. See
// docs/host-abi.md#errors-that-leave-a-signal-handler.
import { objectFreeze } from "../../proc/intrinsics/core.ts"

const NOTHING_THROWN: unknown = objectFreeze({})
/**
 * The last error that left a handler in this Worker. It stays here after it is handled: a later
 * import compares what it caught by identity, so an old error never matches a new one.
 */
let lastThrown: unknown = NOTHING_THROWN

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
