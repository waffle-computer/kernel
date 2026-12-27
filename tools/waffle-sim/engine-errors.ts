import { namesPlace } from "./places.ts"

/** What the engine writes into a `DOMException` that it makes. Nobody can ask it for another text, unlike with an `Error`. */
const WRITTEN_BY_ENGINE = ["stack", "line", "column", "sourceURL"] as const

/** The engine always writes down where that was. What a program has written into an error of its own is the same everywhere. */
const isOfEngine = (error: DOMException & { readonly sourceURL?: unknown }): boolean =>
  [error.stack, error.sourceURL].some((text) => typeof text === "string" && namesPlace(text))

/**
 * Do `act`, in which the engine may refuse something with a `DOMException` of its own. Without the places in it, that is like all others
 * of the simulated browser. An error that the program itself throws meanwhile comes through as it is.
 */
function withoutPlaces<T>(act: () => T): T {
  try {
    return act()
  } catch (error) {
    if (error instanceof DOMException && isOfEngine(error))
      for (const name of WRITTEN_BY_ENGINE) Reflect.deleteProperty(error, name)
    throw error
  }
}

export function cloneByEngine<T>(value: T): T {
  return withoutPlaces(() => structuredClone(value))
}
/** Without a text, the engine has another error than for a bad one. */
export function decodeBase64(...given: [text: string]): string {
  return withoutPlaces(() => atob(...given))
}

const aborted = (): DOMException => new DOMException("The operation was aborted.", "AbortError")
const { abort: engineSignal, timeout: engineTimeout } = AbortSignal
const engineAbort = AbortController.prototype.abort

/**
 * A program gets to the engine's own functions for aborts also through a signal that it has, as in `signal.constructor.abort()`. So they
 * are others while `run` goes on.
 */
export async function withPlainAborts<T>(run: () => Promise<T>): Promise<T> {
  AbortSignal.abort = (reason: unknown = aborted()) => engineSignal.call(AbortSignal, reason)
  AbortSignal.timeout = () => {
    throw new Error(
      "Only the AbortSignal that a program finds under that name has a simulated timeout",
    )
  }
  AbortController.prototype.abort = function (this: AbortController, reason: unknown = aborted()) {
    engineAbort.call(this, reason)
  }
  try {
    return await run()
  } finally {
    Object.assign(AbortSignal, { abort: engineSignal, timeout: engineTimeout })
    AbortController.prototype.abort = engineAbort
  }
}
