/**
 * What the program's end of a lane needs from the browser, kept from before the program runs. JavaScript may replace any
 * global. Bun does: its `performance.now` asks its module for the time, which asks the lane.
 */
import { MAY_STAY } from "./realm-names.ts"

export const fillRandom: <T extends ArrayBufferView>(array: T) => T = crypto.getRandomValues.bind(
  crypto,
) as never
export const report: (text: string) => void = console.error.bind(console)
const descriptorOf = Object.getOwnPropertyDescriptor
const isSame = Object.is
const takeAway = Reflect.deleteProperty

/** What the global object has from these, other objects have too. */
const SHARED: ReadonlySet<object> = new Set([EventTarget.prototype, Object.prototype])
const ownersOf = (owner: object | null): readonly object[] =>
  !owner || SHARED.has(owner)
    ? []
    : [owner].concat(ownersOf(Object.getPrototypeOf(owner) as object | null))
const isObject = (value: unknown): boolean =>
  (typeof value === "object" && value !== null) || typeof value === "function"
/** A number or a text that cannot be taken away can do no harm. So a browser that adds one still runs programs. */
const isConstant = ({ configurable, get, value }: PropertyDescriptor): boolean =>
  !configurable && !get && !isObject(value)

interface Closing {
  readonly owner: object
  readonly name: string
  /** What the browser has put there. */
  readonly was: PropertyDescriptor
}
/**
 * Noted before an adapter comes, so that what it adds or puts in place of these can stay. This also reads `TypeError`, which WebKit
 * needs before it ends this Worker, see `../worker/worker.ts`.
 */
const closing: readonly Closing[] = ownersOf(globalThis).flatMap((owner) =>
  Object.entries(Object.getOwnPropertyDescriptors(owner))
    .filter(([name, was]) => !MAY_STAY.has(name) && !isConstant(was))
    .map(([name, was]) => ({ owner, name, was })),
)
function isStillThere({ owner, name, was }: Closing): boolean {
  const now = descriptorOf(owner, name)
  return (
    now !== undefined && isSame(now.value, was.value) && now.get === was.get && now.set === was.set
  )
}

/**
 * Takes away what a script could do harm with, although it cannot reach the kernel's memory. The locks of the browser tell the
 * kernel which Workers live, its files are in the origin's storage, requests would go past its network, and a Worker of the
 * script's own would have all of this again. An adapter that needs one of the names for itself reads it before.
 *
 * `import()` is no name, and still reaches the network. Only a `Content-Security-Policy` on this Worker's script closes it, with
 * the exact addresses of the adapter's files: `script-src https://site/adapter.js blob: 'unsafe-eval' 'wasm-unsafe-eval';
 * connect-src 'none'`.
 */
export function closeRealm(): void {
  for (const each of closing)
    if (isStillThere(each) && !takeAway(each.owner, each.name))
      throw new Error(`${each.name} stays`)
}

/** The addresses that `URL` has made here. No script can change what `in` does with it. */
const made = Object.create(null) as Record<string, true>
const makeAddress = URL.createObjectURL.bind(URL)
const revokeAddress = URL.revokeObjectURL.bind(URL)
/** Such addresses belong to the whole origin, and any realm of it can revoke them. This one can revoke only its own. */
Object.assign(URL, {
  createObjectURL(from: Blob): string {
    const address = makeAddress(from)
    made[address] = true
    return address
  },
  revokeObjectURL(which: string): void {
    // Once, and without a function that a script could replace.
    const address = `${which}`
    if (!(address in made)) return
    delete made[address]
    revokeAddress(address)
  },
})
