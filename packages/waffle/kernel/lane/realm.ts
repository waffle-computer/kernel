/**
 * What the program's end of a lane needs from the browser, kept from before the program runs. JavaScript may replace any
 * global. Bun does: its `performance.now` asks its module for the time, which asks the lane.
 */
import { MAY_STAY } from "./realm-names.ts"

export const fillRandom: <T extends ArrayBufferView>(array: T) => T = crypto.getRandomValues.bind(
  crypto,
) as never
export const report: (text: string) => void = console.error.bind(console)

/** What the global object has from these, other objects have too. */
const SHARED: ReadonlySet<object> = new Set([EventTarget.prototype, Object.prototype])
const ownersOf = (owner: object | null): readonly object[] =>
  !owner || SHARED.has(owner)
    ? []
    : [owner].concat(ownersOf(Object.getPrototypeOf(owner) as object | null))
/** A number or a text that cannot be taken away can do no harm. So a browser that adds one still runs programs. */
function isConstant(owner: object, name: string): boolean {
  const { configurable, get, value } = Object.getOwnPropertyDescriptor(owner, name)!
  return !configurable && !get && Object(value) !== value
}
/** What the browser has put here. An adapter comes later, and what it adds stays. */
const closing = ownersOf(globalThis).map((owner) => ({
  owner,
  names: Object.getOwnPropertyNames(owner).filter(
    (name) => !MAY_STAY.has(name) && !isConstant(owner, name),
  ),
}))

/**
 * Takes away what a script could do harm with, although it cannot reach the kernel's memory. The locks of the browser tell the
 * kernel which Workers live, its files are in the origin's storage, requests would go past its network, and a Worker of the
 * script's own would have all of this again. An adapter that needs one of the names for itself reads it before.
 */
export function closeRealm(): void {
  for (const { owner, names } of closing)
    for (const name of names)
      if (!Reflect.deleteProperty(owner, name)) throw new Error(`${name} stays`)
}
