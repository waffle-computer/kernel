/**
 * Typed arrays and `Atomics` as code under test finds them. They ask the scheduler before they touch shared memory. For `a[i]` the
 * rewritten code calls `$get`, `$set`, `$maybe`, `$default`, `$change` and `$step`. `docs/development.md` lists ways to reach that
 * memory which go past all this.
 */
import { copyMany, type Part, type Place } from "./bulk.ts"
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
/** Of the elements from this one on. */
const placesOf =
  ({ $first, $scale }: Mark, from: number): Place =>
  (element) =>
    $first + (from + element) * $scale

// Plain accesses of rewritten code

function get(target: Elements, index: number): number {
  const id = target.$id
  if (id === undefined) return target[index]!
  const address = addressOf(target, index)
  if (realm.isQuiet(id, address)) return target[index]!
  realm.baton.step(C.PLAIN_ODDS)
  const value = target[index]!
  realm.saw(Op.READ, id, address, wordOf(value))
  if (target.$scale === 1) realm.read(id, address, value)
  return value
}
function set(target: Elements, index: number, value: number): number {
  const id = target.$id
  if (id === undefined) return (target[index] = value)
  const address = addressOf(target, index)
  if (realm.isQuiet(id, address)) return (target[index] = value)
  realm.baton.step(C.PLAIN_ODDS)
  const old = target[index]!
  target[index] = value
  if (target.$scale === 1) realm.stored(id, address, old, target[index]!)
  realm.saw(Op.WRITE, id, address, wordOf(value))
  return value
}
/** For a?.b[i], neither the field nor the index is evaluated when the base is absent. */
function maybe(read: typeof get) {
  return (
    target: Elements | null | undefined,
    index: () => number,
    field?: (base: Elements) => Elements,
  ) => {
    if (target === null || target === undefined) return undefined
    return read(field ? field(target) : target, index())
  }
}
export const accesses = {
  $get: get,
  $set: set,
  /** `a?.[i]`. */
  $maybe: maybe(get),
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
  $maybe: maybe((target, index) => target[index]!),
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
  "entries",
  "every",
  "filter",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "forEach",
  "includes",
  "indexOf",
  "keys",
  "lastIndexOf",
  "map",
  "reduce",
  "reduceRight",
  "reverse",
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
/** The run fails also when the code under test catches this. */
export function refuse(name: string): never {
  const error = new Error(`The simulator has no ${name} for shared memory`)
  realm.fail(error)
  throw error
}
export const isShared = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (value as Partial<Mark>).$id !== undefined

const typedArray = Object.getPrototypeOf(Int32Array.prototype) as Int32Array
const { set: setMany, subarray, fill, copyWithin } = typedArray
/** Places below zero count from the end, and none lies past it. */
const placeOf = (place: number, length: number): number =>
  place < 0 ? Math.max(place + length, 0) : Math.min(place, length)
const spanOf = (from: number, to: number, length: number): readonly [from: number, to: number] => {
  const first = placeOf(from, length)
  return [first, Math.max(placeOf(to, length), first)]
}
const partOf = (source: ArrayLike<number>, from: number, to: number): ArrayLike<number> =>
  ArrayBuffer.isView(source)
    ? subarray.call(source, from, to)
    : Array.prototype.slice.call(source, from, to)
/** The same copy, but the watch hears of each word that it changes, as it does after `a[i] = b`. */
function told(target: Whole, at: number, part: Part): Part {
  const [id, address] = [target.$id!, addressOf(target, at)]
  if (target.$scale !== 1 || !realm.watch?.stored || realm.isQuiet(id, address)) return part
  return (from, to) => {
    const old = Array.from({ length: to - from }, (_, i) => target[at + from + i]!)
    part(from, to)
    for (const [i, word] of old.entries())
      realm.stored(id, address + from + i, word, target[at + from + i]!)
  }
}
/** What `target.set(source, offset)` does when one of them or both are shared. */
function copyInto(target: Whole, source: ArrayLike<number>, offset: number): void {
  const from = source as Whole
  const { length } = source
  if (target.$id === undefined && from.$id === undefined)
    return setMany.call(target, source, offset)
  const first = Math.trunc(offset) || 0
  // Before anything is written, and also when there is nothing to write.
  if (first < 0 || first + length > target.length) throw new RangeError("offset is out of bounds")
  // It reads everything before it writes, as the browser does, because the two may overlap.
  if (target.$id !== undefined && from.$id !== undefined)
    return copyInto(target, from.slice(), first)
  const part: Part = (a, b) => setMany.call(target, partOf(source, a, b), first + a)
  if (target.$id !== undefined)
    return copyMany(
      Op.WRITE_MANY,
      target.$id,
      placesOf(target, first),
      length,
      told(target, first, part),
    )
  copyMany(Op.READ_MANY, from.$id!, placesOf(from, 0), length, part)
}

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
    override set(source: ArrayLike<number>, offset = 0): void {
      copyInto(this, source, offset)
    }
    override fill(value: number, from = 0, to = this.length): this {
      if (this.$id === undefined) return fill.call(this, value, from, to) as this
      const [first, last] = spanOf(from, to, this.length)
      const part: Part = (a, b) => void fill.call(this, value, first + a, first + b)
      const all = told(this, first, part)
      copyMany(Op.WRITE_MANY, this.$id, placesOf(this, first), last - first, all)
      return this
    }
    /** Messages of the code under test use it. It is no copy: each element is a step, as with `a[i]`. */
    override join(separator?: string): string {
      const elements = this as unknown as Elements
      return Array.from({ length: this.length }, (_, i) => get(elements, i)).join(separator)
    }
    override slice(from = 0, to = this.length): Int32Array<ArrayBuffer> {
      const [first, last] = spanOf(from, to, this.length)
      const copy = new Base(...([last - first] as never[])) as Int32Array<ArrayBuffer>
      copyInto(copy as Whole, subarray.call(this, first, last), 0)
      return copy
    }
    override copyWithin(at: number, from: number, to = this.length): this {
      if (this.$id === undefined) return copyWithin.call(this, at, from, to) as this
      const [first, last] = spanOf(from, to, this.length)
      const target = placeOf(at, this.length)
      copyInto(this, this.slice(first, Math.min(last, first + this.length - target)), target)
      return this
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
/** An array of an actor's own may also be filled from shared memory. */
export function watchCopies(): void {
  typedArray.set = function (this: Int32Array, source: ArrayLike<number>, offset = 0): void {
    copyInto(this as Whole, source, offset)
  }
}
/** Numbers of one word or two, and how many bytes each takes. An access is one step, as to an element of a typed array. */
const READS = { getUint32: 4, getBigInt64: 8 } as const
const WRITES = { setFloat64: 8 } as const
type Read = (this: DataView, offset: number, littleEndian: boolean) => number | bigint
type Write = (this: DataView, offset: number, value: unknown, littleEndian: boolean) => void
/**
 * Only aligned, little-endian accesses have the same steps as a typed array. A proxy keeps the other native DataView methods from
 * reaching the shared bytes behind the scheduler.
 */
function sharedView(view: DataView, id: number): DataView {
  const words = new Int32Array(view.buffer)
  const placeAt = (offset: number, bytes: number, littleEndian: boolean): number => {
    const byte = view.byteOffset + offset
    if (!littleEndian || !Number.isSafeInteger(offset) || byte % bytes !== 0)
      return refuse("unaligned or big-endian DataView access")
    return byte / WORD
  }
  const reader =
    (native: Read, bytes: number) =>
    (offset: number, littleEndian = false): number | bigint => {
      const address = placeAt(offset, bytes, littleEndian)
      if (realm.isQuiet(id, address)) return native.call(view, offset, true)
      realm.baton.step(C.PLAIN_ODDS)
      const value = native.call(view, offset, true)
      realm.saw(Op.READ, id, address, words[address]!)
      return value
    }
  const writer =
    (native: Write, bytes: number) =>
    (offset: number, value: unknown, littleEndian = false): void => {
      const address = placeAt(offset, bytes, littleEndian)
      if (realm.isQuiet(id, address)) return native.call(view, offset, value, true)
      realm.baton.step(C.PLAIN_ODDS)
      native.call(view, offset, value, true)
      realm.saw(Op.WRITE, id, address, words[address]!)
    }
  const { prototype } = DataView
  const methods = new Map<unknown, unknown>([
    ...Object.entries(READS).map(
      ([name, bytes]) =>
        [name, reader(prototype[name as keyof typeof READS] as Read, bytes)] as const,
    ),
    ...Object.entries(WRITES).map(
      ([name, bytes]) =>
        [name, writer(prototype[name as keyof typeof WRITES] as Write, bytes)] as const,
    ),
  ])
  return new Proxy(view, {
    get(target, key) {
      if (methods.has(key)) return methods.get(key)
      if (key === "buffer" || key === "byteLength" || key === "byteOffset") return target[key]
      return refuse("DataView." + String(key))
    },
  })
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
        const view = Reflect.construct(target, args, self) as DataView
        const id = realm.idOf(view.buffer)
        return id === undefined ? view : sharedView(view, id)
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
  load: (view: Whole, index: number) => {
    const value = atomic(Op.LOAD, view, index, () => Atomics.load(view, index))
    if (view.$id !== undefined) realm.loaded(view.$id, addressOf(view, index), wordOf(value))
    return value
  },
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
    if (ms <= 0) return { async: false, value: Wake.TIMED_OUT }
    const address = addressOf(view, index)
    const waiter = baton.enqueue(WaiterState.ASYNC, view.$id, address)
    const value = new Promise<Wake>((settle) => {
      const word = `${view.$id}:${address}`
      promised.add({ waiter, word, at: baton.clock + ms, settle })
    })
    return { async: true, value }
  },
  notify: (view: Whole, index: number, count = Infinity) =>
    view.$id === undefined ? 0 : realm.wake(view.$id, addressOf(view, index), count),
  isLockFree: (size: number) => Atomics.isLockFree(size),
}
