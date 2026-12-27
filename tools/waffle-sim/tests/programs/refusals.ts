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

/** Send all of them in one message, as text, and answer with what arrives. */
export function sendRefusals(channel: Channel): Promise<string> {
  const { port1, port2 } = new MessageChannel()
  const { promise, resolve } = Promise.withResolvers<string>()
  port2.onmessage = ({ data }: MessageEvent<string>) => resolve(data)
  port1.postMessage(JSON.stringify([refusals(channel), failInClone(channel)]))
  return promise
}
