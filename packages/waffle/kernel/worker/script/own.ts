/** The Workers of the package whose files an app's bundler has made. The bundler wrote their addresses into these functions. */
type Make = () => Worker

const own = new WeakSet<Make>()
/** Marks a function that does nothing but make a Worker of the package. */
export function ownScript(make: Make): Make {
  own.add(make)
  return make
}
/**
 * The address of its file, for a message. No browser says it when a Worker can't be loaded. So the function runs once more, with a
 * Worker that only keeps what it is given. An app's own function might do more than make one, and is never asked.
 */
export function addressIn(make: Make): string | undefined {
  if (!own.has(make)) return undefined
  const { Worker: real } = globalThis
  let address: string | undefined
  class Asked extends EventTarget {
    constructor(script: string | URL) {
      super()
      address = String(script)
    }
  }
  globalThis.Worker = Asked as unknown as typeof Worker
  try {
    make()
  } finally {
    globalThis.Worker = real
  }
  return address
}
