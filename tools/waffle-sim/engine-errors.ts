/** What the engine writes into a `DOMException` that it makes. Nobody can ask it for another text, unlike with an `Error`. */
const WRITTEN_BY_ENGINE = ["stack", "line", "column", "sourceURL"] as const

/**
 * Do `act`, in which the engine may refuse something with a `DOMException` of its own. That has the address of the program and paths of
 * this machine in it, which are other ones in the next process. Without them it is like all others of the simulated browser. An error of
 * the program comes through as it is.
 */
function withoutPlaces<T>(act: () => T): T {
  try {
    return act()
  } catch (error) {
    if (error instanceof DOMException)
      for (const name of WRITTEN_BY_ENGINE) Reflect.deleteProperty(error, name)
    throw error
  }
}
const aborted = (): DOMException => new DOMException("The operation was aborted.", "AbortError")

/*
 * Everything a program can name through which the engine makes a `DOMException`. The simulator takes these too, so that no other one gets
 * into a run.
 */

export function cloneByEngine<T>(value: T): T {
  return withoutPlaces(() => structuredClone(value))
}
export function decodeBase64(text: string): string {
  return withoutPlaces(() => atob(text))
}
export class SimAbortController extends AbortController {
  override abort(reason: unknown = aborted()): void {
    super.abort(reason)
  }
}
export function abortedSignal(reason: unknown = aborted()): AbortSignal {
  return AbortSignal.abort(reason)
}
