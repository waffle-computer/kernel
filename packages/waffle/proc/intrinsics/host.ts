import {
  atomicsLoad,
  descriptor,
  reflectApply as apply,
  objectGetPrototypeOf,
  Int32ArrayConstructor,
  BigInt64ArrayConstructor,
  Uint8ArrayConstructor,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  rethrowStackExhaustion,
} from "./core.ts"
import { pageWaits, type WaitAsyncResult } from "./page-waits.ts"
export { MessageChannelConstructor } from "./channels.ts"

const noArguments: readonly unknown[] = []
export { min as mathMin }
const nativeWaitAsync = pageWaits(
  (Atomics as unknown as { waitAsync: Parameters<typeof pageWaits>[0] }).waitAsync,
)
export const atomicsWaitAsync: (
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
) => WaitAsyncResult = nativeWaitAsync

export const Uint32ArrayConstructor = Uint32Array
export const objectCreate = Object.create
export const objectKeys = Object.keys

const prototype = objectGetPrototypeOf(Int32ArrayConstructor.prototype)
type TypedArray = Parameters<typeof typedArrayBuffer>[0]
const byteLengthGetter = descriptor(prototype, "byteLength")!.get!
const tagGetter = descriptor(prototype, Symbol.toStringTag)!.get!
const setMethod = prototype.set
const fillMethod = prototype.fill
export function typedArrayByteLength(view: TypedArray): number {
  return apply(byteLengthGetter, view, noArguments)
}
export function typedArrayFill(
  view: Uint8Array,
  value: number,
  start?: number,
  end?: number,
): void {
  apply(fillMethod, view, [value, start, end])
}
export function typedArraySet(
  view: TypedArray,
  source: ArrayLike<number> | ArrayLike<bigint>,
  offset = 0,
): void {
  apply(setMethod, view, [source, offset])
}
const trunc = Math.trunc,
  min = Math.min,
  max = Math.max
function clampSubarrayIndex(index: number, length: number): number {
  return index < 0 ? max(length + trunc(index), 0) : min(trunc(index) || 0, length)
}
/** Native subarray still consults the mutable .constructor/@@species chain.
 * These private views instead use their captured intrinsic constructor directly.
 * All callers supply integer bounds on one of these three internal view types. */
export function typedArraySubarray<T extends Int32Array | Uint8Array | BigInt64Array>(
  view: T,
  begin = 0,
  end = typedArrayLength(view),
): T {
  const length = typedArrayLength(view)
  const start = clampSubarrayIndex(begin, length),
    count = max(clampSubarrayIndex(end, length) - start, 0)
  const buffer = typedArrayBuffer(view),
    offset = typedArrayByteOffset(view)
  switch (apply(tagGetter, view, noArguments)) {
    case "BigInt64Array":
      return new BigInt64ArrayConstructor(
        buffer,
        offset + start * BigInt64ArrayConstructor.BYTES_PER_ELEMENT,
        count,
      ) as T
    case "Int32Array":
      return new Int32ArrayConstructor(
        buffer,
        offset + start * Int32ArrayConstructor.BYTES_PER_ELEMENT,
        count,
      ) as T
    case "Uint8Array":
      return new Uint8ArrayConstructor(buffer, offset + start, count) as T
    default:
      throw new TypeError("unsupported internal typed array")
  }
}
/** Copy source[begin, end) into target at offset. Short copies use indexed element access,
 * which never consults a prototype, so small pipe writes avoid creating a subarray view. */
export function typedArrayCopy(
  target: Uint8Array,
  offset: number,
  source: Uint8Array,
  begin: number,
  end: number,
): void {
  const count = end - begin
  if (count <= 0) return
  if (count <= 64) {
    for (let index = 0; index < count; index++) target[offset + index] = source[begin + index]!
    return
  }
  const length = typedArrayLength(source)
  if (begin === 0 && end === length) {
    apply(setMethod, target, [source, offset])
    return
  }
  const slice =
    begin >= 0 && end <= length
      ? new Uint8ArrayConstructor(
          typedArrayBuffer(source),
          typedArrayByteOffset(source) + begin,
          count,
        )
      : typedArraySubarray(source, begin, end)
  apply(setMethod, target, [slice, offset])
}
export function isInt32Array(value: unknown): value is Int32Array {
  return apply(tagGetter, value, noArguments) === "Int32Array"
}

export const DataViewConstructor = DataView
// Importing the core is supported without cross-origin isolation. The captured
// constructor is unavailable there; only actual shared-state allocation needs it.
export const SharedArrayBufferConstructor = globalThis.SharedArrayBuffer

const sharedPrototype = SharedArrayBufferConstructor?.prototype
const sharedLength = sharedPrototype && descriptor(sharedPrototype, "byteLength")!.get!
const sharedGrowable = sharedPrototype && descriptor(sharedPrototype, "growable")?.get
export function sharedArrayBufferByteLength(buffer: SharedArrayBuffer): number {
  return apply(sharedLength!, buffer, noArguments)
}

const getUint32 = DataView.prototype.getUint32
const setUint32 = DataView.prototype.setUint32
const setBigUint64 = DataView.prototype.setBigUint64
export function dataViewGetUint32(view: DataView, offset: number, littleEndian = false): number {
  return apply(getUint32, view, [offset, littleEndian])
}
export function dataViewSetUint32(
  view: DataView,
  offset: number,
  value: number,
  littleEndian = false,
): void {
  apply(setUint32, view, [offset, value, littleEndian])
}
export function dataViewSetBigUint64(
  view: DataView,
  offset: number,
  value: bigint,
  littleEndian = false,
): void {
  apply(setBigUint64, view, [offset, value, littleEndian])
}
/** Host time in milliseconds. An executor may replace the global clock with a guest's. */
export const performanceNow = performance.now.bind(performance)
// Relay scheduling passes a closure over private pipe state to the native timer.
export const scheduleTimeout = globalThis.setTimeout.bind(globalThis)
export const cancelTimeout = globalThis.clearTimeout.bind(globalThis)

export function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
  if (!sharedLength) return false
  try {
    apply(sharedLength, value, noArguments)
    return true
  } catch (error) {
    rethrowStackExhaustion(error)
    return false
  }
}

const wasmMemoryBufferGetter = descriptor(WebAssembly.Memory.prototype, "buffer")!.get!
const arrayBufferByteLengthGetter = descriptor(ArrayBuffer.prototype, "byteLength")!.get!
const arrayBufferResizable = descriptor(ArrayBuffer.prototype, "resizable")?.get
const arrayBufferPrototype: object = ArrayBuffer.prototype
export const RangeErrorConstructor = RangeError
const rangeErrorPrototype = RangeError.prototype
/** What Firefox throws, as a plain string, when an allocation runs out of memory. */
const FIREFOX_OUT_OF_MEMORY = "out of memory"
/**
 * Whether `error` is what an engine throws for an allocation it cannot make. Only the error's own
 * prototype counts: guest code can put `RangeError.prototype` behind any other error's prototype.
 */
export function isFailedAllocation(error: unknown): boolean {
  if (error === FIREFOX_OUT_OF_MEMORY) return true
  if (typeof error !== "object" || error === null) return false
  try {
    return objectGetPrototypeOf(error) === rangeErrorPrototype
  } catch (refusal) {
    rethrowStackExhaustion(refusal)
    // A revoked proxy refuses even this read. It is no failed allocation.
    return false
  }
}
/** The memory's current buffer through the captured native getter. */
export function wasmMemoryBuffer(memory: WebAssembly.Memory): ArrayBuffer | SharedArrayBuffer {
  return apply(wasmMemoryBufferGetter, memory, noArguments)
}
/** Read the current buffer through captured natives, including after memory.grow. */
export function wasmMemoryByteLength(memory: WebAssembly.Memory): number {
  const buffer = wasmMemoryBuffer(memory)
  return memoryBufferKind(buffer).byteLength(buffer)
}
/** How to read the buffers of one memory, through captured natives. */
interface MemoryBufferKind {
  readonly shared: boolean
  byteLength(buffer: ArrayBuffer | SharedArrayBuffer): number
  /** Whether growth makes `buffer` itself longer, instead of replacing it. */
  growsInPlace(buffer: ArrayBuffer | SharedArrayBuffer): boolean
}
const sharedKind: MemoryBufferKind = {
  shared: true,
  byteLength: (buffer) => apply(sharedLength!, buffer, noArguments),
  growsInPlace: (buffer) =>
    sharedGrowable !== undefined && apply(sharedGrowable, buffer, noArguments),
}
const privateKind: MemoryBufferKind = {
  shared: false,
  byteLength: (buffer) => apply(arrayBufferByteLengthGetter, buffer, noArguments),
  growsInPlace: (buffer) =>
    arrayBufferResizable !== undefined && apply(arrayBufferResizable, buffer, noArguments),
}
/**
 * The kind of `buffer` and of every later buffer of the same memory. The prototype spares a private
 * buffer the error that `isSharedArrayBuffer` throws and catches for it, up to 1.7 µs a call. Guest
 * JavaScript can replace the prototype, but a getter of the wrong kind throws.
 */
function memoryBufferKind(buffer: ArrayBuffer | SharedArrayBuffer): MemoryBufferKind {
  if (objectGetPrototypeOf(buffer) === arrayBufferPrototype) return privateKind
  return isSharedArrayBuffer(buffer) ? sharedKind : privateKind
}

export const PromiseConstructor = Promise

const promiseThenMethod = Promise.prototype.then

const LONGEST_TIMER_MS = 0x7fffffff
// The backstop fires just after the native deadline, so the native timeout normally wins.
const BACKSTOP_GRACE_MS = 2
/** A native timed Atomics.waitAsync whose promise always settles. WebKit (27.2 in Playwright)
 * can lose or delay the Worker wake for a waitAsync resolution or timeout, leaving the wait, and
 * the Worker's other async waits, pending until something else wakes the Worker. A host timer
 * registered by the Worker itself still fires: just after the native deadline it wakes the
 * Worker and yields one task so a native result already due is delivered first. If none is,
 * it reads the cell: a changed value settles "ok", an unchanged one "timed-out". A late native
 * "ok" for a notify that left the value unchanged therefore reads as "timed-out", so the result
 * is a hint: every caller rechecks its own state after any result. Each call is one fresh native
 * wait, so "ok" never reports a notify from before the call, a zero timeout is a synchronous
 * poll, and the native waiter leaves the list at its own deadline instead of lingering to take
 * later notifies. A deadline past the host timer limit gets no backstop, like an untimed wait.
 */
type TimedWaitAsync = (
  array: Int32Array,
  index: number,
  value: number,
  timeout: number,
) => WaitAsyncResult
export function timedWaitAsync(native: TimedWaitAsync): TimedWaitAsync {
  return (array, index, value, timeout) => {
    const waiting = native(array, index, value, timeout)
    if (!waiting.async || !(timeout >= 0 && timeout <= LONGEST_TIMER_MS - BACKSTOP_GRACE_MS))
      return waiting
    return { async: true, value: backstopped(waiting.value, timeout, array, index, value) }
  }
}
export const atomicsWaitAsyncFor = timedWaitAsync(atomicsWaitAsync)
function backstopped(
  native: Promise<string>,
  timeout: number,
  array: Int32Array,
  index: number,
  value: number,
): Promise<string> {
  return new PromiseConstructor<string>((resolve) => {
    let settled = false
    let timer = scheduleTimeout(() => {
      timer = scheduleTimeout(() => {
        if (!settled) resolve(atomicsLoad(array, index) === value ? "timed-out" : "ok")
      }, 0)
    }, timeout + BACKSTOP_GRACE_MS)
    afterNativePromise(
      native,
      (result) => {
        settled = true
        cancelTimeout(timer)
        resolve(result)
      },
      () => {},
    )
  })
}

export function afterNativePromise<T>(
  promise: Promise<T>,
  fulfilled: (value: T) => void,
  rejected: (cause: unknown) => void,
): void {
  apply(promiseThenMethod, promise, [fulfilled, rejected])
}
