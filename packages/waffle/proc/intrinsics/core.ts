/* Process host intrinsics must be captured before an executor can run guest
 * JavaScript in the same worker realm. Never pass private shared views through
 * a later global/prototype lookup, even when that lookup normally names a native. */

export const atomicsLoad = Atomics.load
export const atomicsStore = Atomics.store
export const atomicsCompareExchange = Atomics.compareExchange
export const atomicsAdd = Atomics.add
export const atomicsAnd = Atomics.and
export const atomicsExchange = Atomics.exchange
export const atomicsNotify = Atomics.notify
const nativeWait = Atomics.wait as (
  view: Int32Array | BigInt64Array,
  index: number,
  expected: number | bigint,
  timeout?: number,
) => ReturnType<typeof Atomics.wait>

interface ParkObserver {
  park(): void
  resume(): void
}

interface WorkerWrites {
  /** Nested host-only waits never reclaim the outer writer's permission. */
  park(attaching?: boolean): boolean
  acknowledgeDrain(): void
  leavePark(): void
  resume(): void
  tryResume(): boolean
  checkpoint(): void
  refuse(): void
}

export let workerWrites: WorkerWrites | undefined

/** Independent of CPU accounting, which starts only after bootstrap. */
export function observeWorkerWrites(writer: WorkerWrites | undefined): void {
  workerWrites = writer
}

let parks: ParkObserver | undefined
const INT64_BITS = 64

/** A guest realm executes one image. Observers see no wait arguments or private cells. */
export function observeWorkerParks(observer: ParkObserver | undefined): void {
  parks = observer
}

/** Whether the word holds another value. Native waits convert `expected` the same way. */
function valueDiffers(
  view: Int32Array | BigInt64Array,
  index: number,
  expected: number | bigint,
): boolean {
  const value = typeof expected === "bigint" ? bigIntAsIntN(INT64_BITS, expected) : expected | 0
  return atomicsLoad(view as Int32Array, index) !== value
}

export const atomicsWait: typeof Atomics.wait = (
  view: Int32Array | BigInt64Array,
  index: number,
  expected: number | bigint,
  timeout?: number,
) => {
  const writer = workerWrites
  if (!parks && !writer) return nativeWait(view, index, expected, timeout)
  const polls = timeout === 0
  // Decided by this one read. The native wait would compare again, and a value that changed back by
  // then would put the image to sleep without an observer.
  const differs = !polls && valueDiffers(view, index, expected)
  // A wait that returns at once is part of the image's running stretch: it reads no clock.
  const observer = polls || differs ? undefined : parks
  observer?.park()
  const parked = writer?.park()
  try {
    return differs ? "not-equal" : nativeWait(view, index, expected, timeout)
  } finally {
    observer?.resume()
    if (parked) writer?.resume()
  }
}

export const BigInt64ArrayConstructor = BigInt64Array
export const BigIntConstructor = BigInt
export const bigIntAsIntN = BigInt.asIntN
export const bigIntAsUintN = BigInt.asUintN
export const NumberConstructor = Number
export const numberIsInteger = Number.isInteger
export const numberIsSafeInteger = Number.isSafeInteger
export const Int32ArrayConstructor = Int32Array
export const Uint8ArrayConstructor = Uint8Array
export const objectFreeze = Object.freeze
export const objectGetPrototypeOf = Object.getPrototypeOf
export const reflectApply = Reflect.apply
const apply = reflectApply
export const descriptor = Object.getOwnPropertyDescriptor
export const objectHasOwn = Object.hasOwn
const prototype = objectGetPrototypeOf(Int32Array.prototype)
const bufferGetter = descriptor(prototype, "buffer")!.get!
const offsetGetter = descriptor(prototype, "byteOffset")!.get!
const lengthGetter = descriptor(prototype, "length")!.get!

type TypedArray = Int32Array | Uint8Array | Uint32Array | BigInt64Array
export function typedArrayBuffer(view: TypedArray): ArrayBufferLike {
  return apply(bufferGetter, view, [])
}
export function typedArrayByteOffset(view: TypedArray): number {
  return apply(offsetGetter, view, [])
}
export function typedArrayLength(view: TypedArray): number {
  return apply(lengthGetter, view, [])
}
// Private collections must not pass their receiver or entries through guest methods.
export const MapConstructor = Map
const mapGetMethod = Map.prototype.get,
  mapSetMethod = Map.prototype.set
const mapHasMethod = Map.prototype.has,
  mapDeleteMethod = Map.prototype.delete
const mapForEachMethod = Map.prototype.forEach
const mapValuesMethod = Map.prototype.values
const mapIteratorNext = objectGetPrototypeOf(new MapConstructor().values()).next as (
  this: MapIterator<unknown>,
) => IteratorResult<unknown>
const mapSizeGetter = descriptor(Map.prototype, "size")!.get!
export function mapFirst<V>(map: ReadonlyMap<unknown, V>): V | undefined {
  return apply(mapIteratorNext, apply(mapValuesMethod, map, []), []).value as V | undefined
}
export function mapGet<K, V>(map: ReadonlyMap<K, V>, key: K): V | undefined {
  return apply(mapGetMethod, map, [key])
}
export function mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  apply(mapSetMethod, map, [key, value])
}
export function mapHas<K, V>(map: ReadonlyMap<K, V>, key: K): boolean {
  return apply(mapHasMethod, map, [key])
}
export function mapDelete<K, V>(map: Map<K, V>, key: K): boolean {
  return apply(mapDeleteMethod, map, [key])
}
export function mapSize(map: ReadonlyMap<unknown, unknown>): number {
  return apply(mapSizeGetter, map, [])
}
export function mapForEach<K, V>(
  map: ReadonlyMap<K, V>,
  callback: (value: V, key: K) => void,
): void {
  apply(mapForEachMethod, map, [callback])
}
export const WeakMapConstructor = WeakMap
const weakMapGetMethod = WeakMap.prototype.get,
  weakMapSetMethod = WeakMap.prototype.set,
  weakMapHasMethod = WeakMap.prototype.has,
  weakMapDeleteMethod = WeakMap.prototype.delete
export function weakMapGet<K extends object, V>(map: WeakMap<K, V>, key: K): V | undefined {
  return apply(weakMapGetMethod, map, [key])
}
export function weakMapSet<K extends object, V>(map: WeakMap<K, V>, key: K, value: V): void {
  apply(weakMapSetMethod, map, [key, value])
}
export function weakMapHas<K extends object, V>(map: WeakMap<K, V>, key: K): boolean {
  return apply(weakMapHasMethod, map, [key])
}
export function weakMapDelete<K extends object, V>(map: WeakMap<K, V>, key: K): boolean {
  return apply(weakMapDeleteMethod, map, [key])
}
export const objectDefineProperty = Object.defineProperty
export const ErrorConstructor = Error
const AggregateErrorConstructor = AggregateError
export const symbolIterator: typeof Symbol.iterator = Symbol.iterator
const functionHasInstance = Function.prototype[Symbol.hasInstance]
export function isInstance<T>(
  value: unknown,
  constructor: abstract new (...args: never[]) => T,
): value is T {
  return reflectApply(functionHasInstance, constructor, [value])
}
const arraySortMethod = Array.prototype.sort
/** Sort an array in place through the captured intrinsic without consulting `Array.prototype.sort`. */
export function arraySort<T>(array: T[], compare: (a: T, b: T) => number): T[] {
  return apply(arraySortMethod, array, [compare]) as T[]
}
/** Define an own array entry without dispatching an inherited indexed setter. */
export function arrayAppend<T>(array: T[], value: T): void {
  const descriptor = {
    __proto__: null,
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  }
  objectDefineProperty(array, array.length, descriptor)
}
function errorIterator(errors: readonly unknown[], length: number) {
  let index = 0
  return {
    __proto__: null,
    next() {
      if (index >= length) return { __proto__: null, done: true as const, value: undefined }
      return { __proto__: null, done: false as const, value: errors[index++] }
    },
  }
}
/** Construct an AggregateError without consulting mutable error globals,
 * Array.prototype[Symbol.iterator], or Object.prototype iteration properties. */
export function createAggregateError(errors: readonly unknown[], message: string): AggregateError {
  const length = errors.length
  const iterable = {
    __proto__: null,
    [symbolIterator]() {
      return errorIterator(errors, length)
    },
  }
  return new AggregateErrorConstructor(iterable, message)
}

/**
 * How each engine words the end of its own stack. See docs/host-abi.md#stack-overflow. This is what
 * `name` and `message` read on the error it throws.
 */
const ENGINE_STACK_ERRORS: readonly { readonly name: string; readonly message: string }[] = [
  // JavaScriptCore ends the sentence, V8 does not.
  { name: "RangeError", message: "Maximum call stack size exceeded." },
  { name: "RangeError", message: "Maximum call stack size exceeded" },
  { name: "InternalError", message: "too much recursion" },
]

/**
 * Whether `error` is what the engine throws when a call does not fit its stack, in WebAssembly or
 * JavaScript. An import must let it out as it is, so that the guest's boundary can end the guest.
 */
export function isStackExhaustion(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  try {
    const { name, message } = error as Error
    for (let index = 0; index < ENGINE_STACK_ERRORS.length; index++) {
      const engine = ENGINE_STACK_ERRORS[index]!
      if (engine.name === name && engine.message === message) return true
    }
    return false
  } catch {
    // A revoked proxy or a throwing getter is nothing an engine made.
    return false
  }
}

/** For a `catch` that answers for any error, or collects it: an overflow must go on out instead. */
export function rethrowStackExhaustion(error: unknown): void {
  if (isStackExhaustion(error)) throw error
}
