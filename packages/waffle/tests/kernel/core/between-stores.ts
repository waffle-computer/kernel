/** Lets a test look at the tables between two stores of TypeScript code. Import it before the core, which keeps `Atomics.store`. */
const { store } = Atomics
let look: (() => void) | undefined
Atomics.store = new Proxy(store, {
  apply(target, receiver, args) {
    const now = look
    // What it calls may store too.
    look = undefined
    now?.()
    look = now
    return Reflect.apply(target, receiver, args)
  },
})
/** `call`, with `before` in front of each of its stores. */
export function beforeStores<T>(before: () => void, call: () => T): T {
  look = before
  try {
    return call()
  } finally {
    look = undefined
  }
}
