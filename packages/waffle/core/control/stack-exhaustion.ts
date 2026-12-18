// How to recognise the engine's own stack limit. See docs/host-abi.md#stack-overflow.

/** How each engine words a stack overflow: what `name` and `message` read on the error it throws. */
const ENGINE_STACK_ERRORS: readonly { readonly name: string; readonly message: string }[] = [
  // JavaScriptCore ends the sentence, V8 does not.
  { name: "RangeError", message: "Maximum call stack size exceeded." },
  { name: "RangeError", message: "Maximum call stack size exceeded" },
  { name: "InternalError", message: "too much recursion" },
]

/**
 * Whether `error` is what the engine throws when a call does not fit its stack, in WebAssembly or
 * JavaScript. An import must let it out as it is, so that the guest's boundary can end the guest.
 */
export function isStackExhaustion(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  try {
    const { name, message } = error as Error
    for (let index = 0; index < ENGINE_STACK_ERRORS.length; index++) {
      const engine = ENGINE_STACK_ERRORS[index]!
      if (engine.name === name && engine.message === message) return true
    }
    return false
  } catch {
    // A revoked proxy or a throwing getter is nothing an engine made.
    return false
  }
}

/** For a `catch` that answers for any error, or collects it: an overflow must go on out instead. */
export function rethrowStackExhaustion(error: unknown): void {
  if (isStackExhaustion(error)) throw error
}
