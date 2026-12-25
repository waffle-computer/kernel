/**
 * Typed arrays and `Atomics` as code under test finds them. Every access to shared memory asks the scheduler first. The
 * rewritten code calls `$get`, `$set`, `$maybe`, `$default`, `$change` and `$step` for every `a[i]`.
 */
import { C, WaiterState } from "./control.ts"
import { Op, OWN_MEMORY, realm, Wake } from "./realm.ts"

type View =
  | Int8Array
  | Int32Array
  | Uint32Array
  | Uint16Array
  | Uint8Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array
type Constructor = new (...args: never[]) => View
/** What the simulator adds to a view of the memory under test. */
interface Mark {
  /** The number of the memory, from 1, or nothing for memory of its own. */
  readonly $id?: number
  /** Where the view begins, and how many 32-bit words an element has. */
  readonly $first: number
  readonly $scale: number
}
type Elements = Mark & Record<number, number>
type Whole = Int32Array & Mark

const WORD = 4
const wordOf = (value: number | bigint): number =>
  typeof value === "bigint" ? Number(BigInt.asIntN(32, value)) : value | 0
const addressOf = ({ $first, $scale }: Mark, index: number): number =>
  $first + Math.floor(index * $scale)

// Plain accesses of rewritten code

function get(target: Elements, index: number): number {
  const id = target.$id
  if (id === undefined) return target[index]!
  const address = addressOf(target, index)
  if (realm.isQuiet(id, address)) return target[index]!
  realm.baton.step(C.PLAIN_ODDS)
  const value = target[index]!
  realm.saw(Op.READ, id, address, wordOf(value))
  return value
}
function set(target: Elements, index: number, value: number): number {
  const id = target.$id
  if (id === undefined) return (target[index] = value)
  const address = addressOf(target, index)
  if (realm.isQuiet(id, address)) return (target[index] = value)
  realm.baton.step(C.PLAIN_ODDS)
  target[index] = value
  realm.saw(Op.WRITE, id, address, wordOf(value))
  return value
}
export const accesses = {
  $get: get,
  $set: set,
  /** `a?.[i]`. */
  $maybe: (target: Elements | null | undefined, index: () => number) =>
    target ? get(target, index()) : undefined,
  /** `a[i] ??= b`. */
  $default: (target: Elements, index: number, make: () => number) =>
    get(target, index) ?? set(target, index, make()),
  /** `a[i] += b`: a read and a write, and somebody may come between them. */
  $change: (target: Elements, index: number, change: (old: number) => number) =>
    set(target, index, change(get(target, index))),
  $step: (target: Elements, index: number, by: 1 | -1, isPrefix: boolean) => {
    const old = get(target, index)
    const next = set(target, index, old + by)
    return isPrefix ? next : old
  },
}
/** The names that rewritten code calls. */
export const ACCESS_NAMES: readonly string[] = Object.keys(accesses)
/** The same for code that runs while nobody else does. */
export const plainAccesses: Readonly<Record<string, unknown>> = {
  $get: (target: Elements, index: number) => target[index],
  $set: (target: Elements, index: number, value: number) => (target[index] = value),
  $maybe: (target: Elements | null | undefined, index: () => number) => target?.[index()],
  $default: (target: Elements, index: number, make: () => number) => (target[index] ??= make()),
  $change: (target: Elements, index: number, change: (old: number) => number) =>
    (target[index] = change(target[index]!)),
  $step: (target: Elements, index: number, by: 1 | -1, isPrefix: boolean) => {
    const old = target[index]!
    target[index] = old + by
    return isPrefix ? old + by : old
  },
}

// Typed arrays

/** They would read or write the memory without the scheduler knowing. */
const REFUSED = [
  "at",
  "copyWithin",
  "entries",
  "every",
  "fill",
  "filter",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "forEach",
  "includes",
  "indexOf",
  "join",
  "keys",
  "lastIndexOf",
  "map",
  "reduce",
  "reduceRight",
  "reverse",
  "set",
  "slice",
  "some",
  "sort",
  // Of the whole array, also when it is somewhere inside what `JSON.stringify` gets.
  "toJSON",
  "toReversed",
  "toSorted",
  "values",
  "with",
  Symbol.iterator,
] as const
export const refuse = (name: string): never => {
  throw new Error(`The simulator has no ${name} for shared memory`)
}
export const isShared = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (value as Partial<Mark>).$id !== undefined

function marked(Base: Constructor): Constructor {
  const Marked = class extends (Base as unknown as Int32ArrayConstructor) {
    readonly $id: number | undefined
    readonly $first: number
    readonly $scale: number
    constructor(...args: [ArrayBuffer, number?, number?]) {
      super(...args)
      this.$id = realm.idOf(this.buffer)
      this.$first = this.byteOffset / WORD
      this.$scale = this.BYTES_PER_ELEMENT / WORD
    }
  }
  for (const name of REFUSED)
    Object.defineProperty(Marked.prototype, name, { value: () => refuse(String(name)) })
  return Marked as unknown as Constructor
}
/** `new Int32Array(shared)` is watched, and `new Int32Array(8)` is not. */
function watched(Base: Constructor): Constructor {
  const Marked = marked(Base)
  return new Proxy(Base, {
    construct(target, args: readonly unknown[], self) {
      const [first] = args
      if (realm.idOf(first) !== undefined) return new Marked(...(args as never[]))
      if (isShared(first)) refuse("copy")
      return Reflect.construct(target, args, self) as View
    },
  })
}
/** An array of an actor's own could still be filled from shared memory. */
export function refuseCopies(): void {
  const typedArray = Object.getPrototypeOf(Int32Array.prototype) as Int32Array
  const { set } = typedArray
  typedArray.set = function (this: Int32Array, source: ArrayLike<number>, offset?: number): void {
    if (isShared(source)) refuse("copy")
    set.call(this, source, offset)
  }
}
export const views: Readonly<Record<string, unknown>> = Object.assign(
  Object.fromEntries(
    [
      Int8Array,
      Int32Array,
      Uint32Array,
      Uint16Array,
      Uint8Array,
      Float64Array,
      BigInt64Array,
      BigUint64Array,
    ].map((Base) => [Base.name, watched(Base as unknown as Constructor)]),
  ),
  {
    DataView: new Proxy(DataView, {
      construct(target, args: readonly unknown[], self) {
        if (realm.idOf(args[0]) !== undefined) refuse("DataView")
        return Reflect.construct(target, args, self) as DataView
      },
    }),
  },
)

// Atomics

type Simple = "add" | "sub" | "and" | "or" | "xor" | "exchange"
function atomic(op: Op, view: Whole, index: number, run: () => number): number {
  const id = view.$id
  if (id === undefined) return run()
  const address = addressOf(view, index)
  realm.baton.step(C.ATOMIC_ODDS, op === Op.STORE || op === Op.CHANGE)
  const old = view[index]!
  const value = run()
  realm.changed(id, address, old, view[index]!)
  realm.saw(op, id, address, value)
  return value
}
const simple =
  (name: Simple) =>
  (view: Whole, index: number, value: number): number =>
    atomic(Op.CHANGE, view, index, () => Atomics[name](view, index, value))

export const atomics = {
  load: (view: Whole, index: number) =>
    atomic(Op.LOAD, view, index, () => Atomics.load(view, index)),
  store: (view: Whole, index: number, value: number) =>
    atomic(Op.STORE, view, index, () => Atomics.store(view, index, value)),
  add: simple("add"),
  sub: simple("sub"),
  and: simple("and"),
  or: simple("or"),
  xor: simple("xor"),
  exchange: simple("exchange"),
  compareExchange: (view: Whole, index: number, expected: number, value: number) =>
    atomic(Op.CHANGE, view, index, () => Atomics.compareExchange(view, index, expected, value)),
  wait: (view: Whole, index: number, expected: number, ms = Infinity) => {
    const isShared = view.$id !== undefined
    const address = isShared ? addressOf(view, index) : index
    return realm.sleep(view.$id ?? OWN_MEMORY, address, () => view[index] === expected, ms)
  },
  waitAsync: (view: Whole, index: number, expected: number, ms = Infinity) => {
    if (view.$id === undefined) return refuse("Atomics.waitAsync outside of it, only")
    const { baton, promised } = realm
    const same = atomic(Op.WAIT_ASYNC, view, index, () => Number(view[index] === expected))
    if (same === 0) return { async: false, value: Wake.NOT_EQUAL }
    const waiter = baton.enqueue(WaiterState.ASYNC, view.$id, addressOf(view, index))
    const value = new Promise<Wake>((settle) => {
      promised.add({ waiter, at: baton.clock + ms, settle })
    })
    return { async: true, value }
  },
  notify: (view: Whole, index: number, count = Infinity) =>
    view.$id === undefined ? 0 : realm.wake(view.$id, addressOf(view, index), count),
  isLockFree: (size: number) => Atomics.isLockFree(size),
}
