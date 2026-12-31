import { resolve, sep } from "node:path"
import { namesProgram } from "./program.ts"

const CHECKOUT = resolve(import.meta.dir, "..", "..") + sep
const LOCATION = ["stack", "sourceURL"] as const

/** What the engine writes into a `DOMException` that it makes. Nobody can ask it for another text, unlike with an `Error`. */
const WRITTEN_BY_ENGINE = [...LOCATION, "line", "column"] as const

/** A getter may have thrown the program's own exception. Never run its getters in turn. */
function isOfEngine(error: DOMException): boolean {
  for (const key of LOCATION) {
    const text: unknown = Object.getOwnPropertyDescriptor(error, key)?.value
    if (typeof text === "string" && (text.includes(CHECKOUT) || namesProgram(text))) return true
  }
  return false
}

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
const engineSignal = AbortSignal.abort
const engineAbort = AbortController.prototype.abort
const engineAny = AbortSignal.any

function plainAbort(this: AbortController, reason: unknown = aborted()): void {
  engineAbort.call(this, reason)
}

/** The reason of the joined signals of a run that is over. */
const RUN_OVER = Symbol("The simulated run is over")

/**
 * WebKit keeps a signal of `AbortSignal.any` for as long as it may still abort, also when only its own listener leads to what could abort
 * it. That would keep every program of a run. So each of these signals has `over` as one more source, which aborts when the run is over.
 * The first listener keeps that from those of the program.
 */
function anyUntil(over: AbortSignal): typeof AbortSignal.any {
  return (signals) => {
    const joined = engineAny.call(AbortSignal, [...signals, over])
    const first = (event: Event): void => {
      if (joined.reason === RUN_OVER) event.stopImmediatePropagation()
    }
    joined.addEventListener("abort", first, { capture: true })
    return joined
  }
}

/**
 * A program gets to the engine's own functions for aborts also through a signal that it has, as in `signal.constructor.abort()`. So they
 * are others while `run` goes on.
 */
export async function withPlainAborts<T>(run: () => Promise<T>): Promise<T> {
  const { abort, any, timeout } = AbortSignal
  const controllerAbort = AbortController.prototype.abort
  const over = new AbortController()
  try {
    AbortSignal.any = anyUntil(over.signal)
    AbortSignal.abort = (reason: unknown = aborted()) => engineSignal.call(AbortSignal, reason)
    AbortSignal.timeout = () => {
      throw new Error(
        "Only the AbortSignal that a program finds under that name has a simulated timeout",
      )
    }
    AbortController.prototype.abort = plainAbort
    return await run()
  } finally {
    Object.assign(AbortSignal, { abort, any, timeout })
    AbortController.prototype.abort = controllerAbort
    engineAbort.call(over, RUN_OVER)
  }
}
