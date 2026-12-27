/** All ways in which the engine makes a `DOMException` for a program. */
export interface Refusal {
  readonly name: string
  readonly stack: string | undefined
  /** Where it was made. Only some engines tell that. */
  readonly sourceURL: string | undefined
}
interface Channel {
  post(message: unknown): void
}

function refusalOf(act: () => unknown): Refusal {
  try {
    act()
  } catch (error) {
    const { name, stack, sourceURL } = error as Error & { readonly sourceURL?: string }
    return { name, stack, sourceURL }
  }
  throw new Error("Nothing was refused")
}
/** Past the global of that name. */
function abortByConstructor(): never {
  const { constructor } = new AbortController().signal
  throw (constructor as typeof AbortSignal).abort().reason
}
function abortByController(): never {
  const controller = new AbortController()
  controller.abort()
  throw controller.signal.reason
}

export function refusals(channel: Channel): readonly Refusal[] {
  return [
    () => structuredClone(Promise.resolve()),
    () => channel.post(Promise.resolve()),
    () => atob("*"),
    () => AbortSignal.abort().throwIfAborted(),
    () => AbortSignal.any([AbortSignal.abort()]).throwIfAborted(),
    abortByController,
    abortByConstructor,
  ].map(refusalOf)
}

/** The engine clones this one by itself, and runs the getter meanwhile. */
const tagged = {
  [Symbol.toStringTag]: "Tagged",
  get field(): never {
    throw new RangeError("from the getter")
  },
}
export function failInClone(channel: Channel): readonly Refusal[] {
  return [() => structuredClone(tagged), () => channel.post(tagged)].map(refusalOf)
}

const written = { stack: "of the program", sourceURL: "a.js", line: 3, column: 4 }
/** Whether an error comes through with all that the program itself has written into it. */
export function keepsWritten(channel: Channel): readonly boolean[] {
  const own = Object.assign(new DOMException("own", "AbortError"), written)
  const throwing = {
    [Symbol.toStringTag]: "Tagged",
    get field(): never {
      throw own
    },
  }
  return [() => structuredClone(throwing), () => channel.post(throwing)].map((act) => {
    try {
      act()
      return false
    } catch (error) {
      return (
        error === own &&
        Object.entries(written).every(([key, value]) => Reflect.get(own, key) === value)
      )
    }
  })
}

/** The name of the error of `atob` without its argument. */
export function decodeNothing(): string {
  return refusalOf(() => (atob as () => string)()).name
}

/** An address as the engine gives them out. */
const ADDRESS = "blob:01234567-89ab-cdef-0123-456789abcdef"
/** Send that as `kind`, and go on as if nothing had happened. */
export function sendAddress(kind: "text" | "bytes"): void {
  const { port1, port2 } = new MessageChannel()
  port2.start()
  try {
    port1.postMessage(kind === "text" ? { from: ADDRESS } : new TextEncoder().encode(ADDRESS))
  } catch {}
}
export function address(): string {
  return ADDRESS
}

/** Send all of them in one message, as text, and answer with what arrives. */
export function sendRefusals(channel: Channel): Promise<string> {
  const { port1, port2 } = new MessageChannel()
  const { promise, resolve } = Promise.withResolvers<string>()
  port2.onmessage = ({ data }: MessageEvent<string>) => resolve(data)
  port1.postMessage(JSON.stringify([refusals(channel), failInClone(channel)]))
  return promise
}
