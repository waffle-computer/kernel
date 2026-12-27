/* Process host intrinsics must be captured before an executor can run guest
 * JavaScript in the same worker realm. Never pass private shared views through
 * a later global/prototype lookup, even when that lookup normally names a native. */

export const atomicsLoad = Atomics.load
export const atomicsStore = Atomics.store
export const atomicsCompareExchange = Atomics.compareExchange
export const atomicsAdd = Atomics.add
export const atomicsExchange = Atomics.exchange
export const atomicsNotify = Atomics.notify
/*
 * Every blocking wait of a Worker goes through `sleep`, also one that a guest asked for. See
 * "A sleeping Worker holds up garbage collection" in plans/browser-workarounds.md.
 */

type Wait = <T extends Int32Array | BigInt64Array>(
  view: T,
  index: number,
  expected: T[number],
  timeout?: number,
  interrupted?: () => boolean,
) => ReturnType<typeof Atomics.wait>

const nativeWait = Atomics.wait as Wait
const max = Math.max
const min = Math.min

/** The first sleep between two allocations, and the longest one. Each is twice as long as the last. */
export const FIRST_SLEEP_MS = 16
export const LONGEST_SLEEP_MS = 10_000
/** One tick of the coarsest page clock. */
const CLOCK_TICK_MS = 1
/** More than JavaScriptCore serves from a free list. */
const GARBAGE_BYTES = 1024

// The pure marks keep all of this out of Workers that never sleep.
/**
 * JavaScriptCore (including Bun) sets sourceURL in modules and data: and blob: Workers.
 * It needs error stacks enabled when this module loads. With Error.stackTraceLimit set to
 * zero or undefined, or under indirect eval in WebKit, the wait stays native.
 */
export const isJavaScriptCore = /* @__PURE__ */ Object.hasOwn(
  /* @__PURE__ */ new Error(),
  "sourceURL",
)
/** Kept, so that no compiler can leave the allocation out. */
let garbage: Uint8Array | undefined

/** The last allocation, for a test that makes sure there was one. */
export const lastGarbage = (): Uint8Array | undefined => garbage

/** `wait`, interrupted to allocate at growing intervals. `now` may be a coarse clock. */
export function sleepInSteps(wait: Wait, now: () => number): Wait {
  return (view, index, expected, timeout, interrupted) => {
    const limit = timeout === undefined || timeout !== timeout ? Infinity : timeout
    const start = now()
    const first = wait(view, index, expected, min(limit, FIRST_SLEEP_MS))
    if (first !== "timed-out" || limit <= FIRST_SLEEP_MS) return first
    for (let step = FIRST_SLEEP_MS * 2; ; step = min(step * 2, LONGEST_SLEEP_MS)) {
      // JavaScriptCore looks here whether a collection waits for this thread.
      garbage = new Uint8ArrayConstructor(GARBAGE_BYTES)
      // Both readings can be a tick off. With one more the wait never ends early.
      const left = max(limit - (now() - start) + CLOCK_TICK_MS, 0)
      // A notify during collection missed us. Check for interruption just before sleeping again.
      if (interrupted?.()) return "ok"
      const result = wait(view, index, expected, min(left, step))
      // The word changed between two sleeps. Whoever changed it meant to wake this waiter.
      if (result === "not-equal") return "ok"
      if (result === "ok" || left <= step) return result
    }
  }
}

/** A kernel sleeper checks its word again after an early wake. Cap each native sleep so a page collection can proceed. */
const KERNEL_STEP_MS = 1000
export const kernelWait: Wait = isJavaScriptCore
  ? /* @__PURE__ */ sleepInSteps(
      (words, at, expected, ms) =>
        nativeWait(words, at, expected, min(ms ?? Infinity, KERNEL_STEP_MS)),
      () => performance.now(),
    )
  : nativeWait

const inSteps = /* @__PURE__ */ sleepInSteps(
  nativeWait,
  /* @__PURE__ */ performance.now.bind(performance),
)

/**
 * `Atomics.wait`. In JavaScriptCore a Worker that falls asleep in the middle of its own garbage
 * collection keeps the collector's helper threads until it wakes. A page that has to collect then
 * stands still for as long. So there the wait wakes now and then to allocate, which lets the
 * collection end.
 *
 * Nobody waits on the word between two sleeps, so a bare `notify` is lost there. In every engine a
 * waiter can miss one just before it falls asleep, so a correct program changes the word first, and
 * then the next sleep returns at once. A waiter also loses its place in the line when it wakes.
 */
export const sleep: Wait = (view, index, expected, timeout, interrupted) =>
  !isJavaScriptCore || (timeout !== undefined && timeout <= FIRST_SLEEP_MS)
    ? nativeWait(view, index, expected, timeout)
    : inSteps(view, index, expected, timeout, interrupted)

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

/** The observers of another copy of this module, in a file that was built on its own. */
interface ObserverCopy {
  observeWorkerWrites(writer: WorkerWrites | undefined): void
  observeWorkerParks(observer: ParkObserver | undefined): void
}

/** Told of a change only. A wait never looks here. */
const followers: ObserverCopy[] = []

export let workerWrites: WorkerWrites | undefined

/** Independent of CPU accounting, which starts only after bootstrap. */
export function observeWorkerWrites(writer: WorkerWrites | undefined): void {
  workerWrites = writer
  for (let index = 0; index < followers.length; index++)
    followers[index]!.observeWorkerWrites(writer)
}

let parks: ParkObserver | undefined
const INT64_BITS = 64

/** A guest realm executes one image. Observers see no wait arguments or private cells. */
export function observeWorkerParks(observer: ParkObserver | undefined): void {
  parks = observer
  for (let index = 0; index < followers.length; index++)
    followers[index]!.observeWorkerParks(observer)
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

export const atomicsWait: Wait = (view, index, expected, timeout, interrupted) => {
  const writer = workerWrites
  if (!parks && !writer) return sleep(view, index, expected, timeout, interrupted)
  const polls = timeout === 0
  // Decided by this one read. The native wait would compare again, and a value that changed back by
  // then would put the image to sleep without an observer.
  const differs = !polls && valueDiffers(view, index, expected)
  // A wait that returns at once is part of the image's running stretch: it reads no clock.
  const observer = polls || differs ? undefined : parks
  observer?.park()
  const parked = writer?.park()
  try {
    return differs ? "not-equal" : sleep(view, index, expected, timeout, interrupted)
  } finally {
    observer?.resume()
    if (parked) writer?.resume()
  }
}

export const BigInt64ArrayConstructor = BigInt64Array
export const BigIntConstructor = BigInt
export const bigIntAsIntN = BigInt.asIntN
export const NumberConstructor = Number
export const numberIsInteger = Number.isInteger
export const Int32ArrayConstructor = Int32Array
export const Uint8ArrayConstructor = Uint8Array
export const objectFreeze = Object.freeze
export const objectGetPrototypeOf = Object.getPrototypeOf
export const reflectApply = Reflect.apply
const apply = reflectApply
export const descriptor = Object.getOwnPropertyDescriptor
const prototype = objectGetPrototypeOf(Int32Array.prototype)
const bufferGetter = descriptor(prototype, "buffer")!.get!
const offsetGetter = descriptor(prototype, "byteOffset")!.get!
const lengthGetter = descriptor(prototype, "length")!.get!

const noArguments: readonly unknown[] = []
type TypedArray = Int32Array | Uint8Array | Uint32Array | BigInt64Array | BigUint64Array
export function typedArrayBuffer(view: TypedArray): ArrayBufferLike {
  return apply(bufferGetter, view, noArguments)
}
export function typedArrayByteOffset(view: TypedArray): number {
  return apply(offsetGetter, view, noArguments)
}
export function typedArrayLength(view: TypedArray): number {
  return apply(lengthGetter, view, noArguments)
}
// Private collections must not pass their receiver or entries through guest methods.
export const MapConstructor = Map
const mapGetMethod = Map.prototype.get,
  mapSetMethod = Map.prototype.set
const mapDeleteMethod = Map.prototype.delete
const mapForEachMethod = Map.prototype.forEach
const mapSizeGetter = descriptor(Map.prototype, "size")!.get!
export function mapGet<K, V>(map: ReadonlyMap<K, V>, key: K): V | undefined {
  return apply(mapGetMethod, map, [key])
}
export function mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  apply(mapSetMethod, map, [key, value])
}
export function mapDelete<K, V>(map: Map<K, V>, key: K): boolean {
  return apply(mapDeleteMethod, map, [key])
}
export function mapSize(map: ReadonlyMap<unknown, unknown>): number {
  return apply(mapSizeGetter, map, noArguments)
}
export function mapForEach<K, V>(
  map: ReadonlyMap<K, V>,
  callback: (value: V, key: K) => void,
): void {
  apply(mapForEachMethod, map, [callback])
}
export const ErrorConstructor = Error
const functionHasInstance = Function.prototype[Symbol.hasInstance]
export function isInstance<T>(
  value: unknown,
  constructor: abstract new (...args: never[]) => T,
): value is T {
  return reflectApply(functionHasInstance, constructor, [value])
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
