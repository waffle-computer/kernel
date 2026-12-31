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
const engineRemove = EventTarget.prototype.removeEventListener
const setOnAbort = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "onabort")!.set!

function plainAbort(this: AbortController, reason: unknown = aborted()): void {
  engineAbort.call(this, reason)
}

type AddListener = typeof EventTarget.prototype.addEventListener
type Listener = Parameters<AddListener>[1]

/**
 * WebKit keeps a signal of `AbortSignal.any` for as long as it has a listener and may still abort, also when only that listener leads to
 * what could abort it. That would keep every program of a run. So these signals lose their listeners for `abort` when the run is over.
 * Nothing aborts for that, because the engine itself may wait for it, as in `pipeTo`, and would call the program.
 */
class JoinedSignals {
  /** Gone after the run: somebody may still have the functions of the run then. */
  private listeners: Map<EventTarget, Set<Listener>> | undefined = new Map()

  any(signals: AbortSignal[]): AbortSignal {
    const joined = engineAny.call(AbortSignal, signals)
    this.listeners?.set(joined, new Set())
    return joined
  }

  heard(target: EventTarget, listener: Listener): void {
    this.listeners?.get(target)?.add(listener)
  }

  letGo(): void {
    const all = this.listeners ?? []
    this.listeners = undefined
    for (const [signal, listeners] of all) {
      setOnAbort.call(signal, null)
      for (const listener of listeners) {
        engineRemove.call(signal, "abort", listener, false)
        engineRemove.call(signal, "abort", listener, true)
      }
    }
  }
}

/** With the names and lengths of the engine's own. Not made in the run, because whoever keeps one of them keeps all that is around it. */
const notingFor = (joined: JoinedSignals, engineAdd: AddListener) => ({
  any(signals: AbortSignal[]): AbortSignal {
    return joined.any(signals)
  },
  addEventListener(this: EventTarget, _type: string, listener: Listener): void {
    engineAdd.apply(this, arguments as unknown as Parameters<AddListener>)
    joined.heard(this, listener)
  },
})

const plainAborted = (reason: unknown = aborted()): AbortSignal =>
  engineSignal.call(AbortSignal, reason)

function refusedTimeout(): never {
  throw new Error(
    "Only the AbortSignal that a program finds under that name has a simulated timeout",
  )
}

/**
 * A program gets to the engine's own functions for aborts also through a signal that it has, as in `signal.constructor.abort()`. So they
 * are others while `run` goes on.
 */
export async function withPlainAborts<T>(run: () => Promise<T>): Promise<T> {
  const { abort, any, timeout } = AbortSignal
  const controllerAbort = AbortController.prototype.abort
  const { addEventListener } = EventTarget.prototype
  const joined = new JoinedSignals()
  const noting = notingFor(joined, addEventListener)
  try {
    Object.assign(AbortSignal, { abort: plainAborted, any: noting.any, timeout: refusedTimeout })
    AbortController.prototype.abort = plainAbort
    EventTarget.prototype.addEventListener = noting.addEventListener
    return await run()
  } finally {
    Object.assign(AbortSignal, { abort, any, timeout })
    AbortController.prototype.abort = controllerAbort
    EventTarget.prototype.addEventListener = addEventListener
    joined.letGo()
  }
}
