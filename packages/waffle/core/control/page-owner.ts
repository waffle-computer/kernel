/** Whether this global can construct a runtime right now. */
export const RuntimeAvailabilityState = Object.freeze({
  Free: "free",
  Held: "held",
  Unavailable: "unavailable",
} as const)

interface ObservedOwner {
  /** Only this owner's actual release settles the wait, even after a failed stop. */
  readonly released: (signal?: AbortSignal) => Promise<void>
}

export type RuntimeAvailability =
  | { readonly state: typeof RuntimeAvailabilityState.Free }
  | (ObservedOwner & {
      /** A live runtime, construction or unfinished retirement. */
      readonly state: typeof RuntimeAvailabilityState.Held
      /** Wait for release or a settled failure. Read the page again after waking. */
      readonly changed: (signal: AbortSignal) => Promise<void>
    })
  | (ObservedOwner & {
      /** Retirement failed with no more work pending. Only actual release can supersede it. */
      readonly state: typeof RuntimeAvailabilityState.Unavailable
      readonly error: unknown
    })

const free = Object.freeze({ state: RuntimeAvailabilityState.Free })
const ownerKey = Symbol.for("waffle.runtime.owner")
const owners = globalThis as typeof globalThis & { [ownerKey]?: () => RuntimeAvailability }

/** A snapshot grants no rights. Only createRuntime can claim the page. */
export function runtimeAvailability(): RuntimeAvailability {
  const read = owners[ownerKey]
  return read === undefined ? free : read()
}

/** A cancelled caller must leave no reaction attached to a potentially permanent owner. */
class Notice {
  private listeners: Set<() => void> | undefined = new Set()

  readonly wait = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(signal.reason)
    const listeners = this.listeners
    if (!listeners) return Promise.resolve()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const cancel = () => {
      listeners.delete(wake)
      reject(signal?.reason)
    }
    const wake = () => {
      signal?.removeEventListener("abort", cancel)
      resolve()
    }
    listeners.add(wake)
    signal?.addEventListener("abort", cancel, { once: true })
    return promise
  }

  notify(): void {
    const listeners = this.listeners
    if (!listeners) return
    this.listeners = undefined
    for (const wake of listeners) wake()
  }
}

/** The global guard retains the owner's resources. Other bundles can only read its snapshot. */
export class PageRuntimeOwner {
  display?: Promise<unknown>
  audio?: Promise<unknown>
  media?: Promise<unknown>
  disposal?: Promise<void>
  private readonly change = new Notice()
  private readonly releaseNotice = new Notice()
  private availability: RuntimeAvailability = Object.freeze({
    state: RuntimeAvailabilityState.Held,
    changed: this.change.wait,
    released: this.releaseNotice.wait,
  })
  private readonly token = () => this.availability

  constructor() {
    if (owners[ownerKey] !== undefined)
      throw new Error("A live page runtime already owns this page")
    owners[ownerKey] = this.token
  }

  unavailable(error: unknown): void {
    if (
      owners[ownerKey] !== this.token ||
      this.availability.state !== RuntimeAvailabilityState.Held
    )
      return
    this.availability = Object.freeze({
      state: RuntimeAvailabilityState.Unavailable,
      error,
      released: this.releaseNotice.wait,
    })
    this.change.notify()
  }

  release(): void {
    if (owners[ownerKey] !== this.token) return
    delete owners[ownerKey]
    this.releaseNotice.notify()
    this.change.notify()
  }
}
