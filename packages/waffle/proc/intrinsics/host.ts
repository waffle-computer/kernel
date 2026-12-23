import {
  atomicsCompareExchange,
  atomicsLoad,
  descriptor,
  isInstance,
  objectFreeze,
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
export const objectGetOwnPropertyDescriptor = descriptor

const noArguments: readonly unknown[] = []
const hostRealm = globalThis
const nativeClone = hostRealm.structuredClone
export function cloneStructured<T>(value: T): T {
  return apply(nativeClone<T>, hostRealm, [value])
}
const portPrototype = globalThis.MessagePort?.prototype
const nativePortPostMessage = portPrototype?.postMessage
const nativePortClose = portPrototype?.close
const nativePortOnmessageSet = portPrototype && descriptor(portPrototype, "onmessage")?.set

export function postPortMessage(receiver: MessagePort, message: unknown): void {
  apply(nativePortPostMessage!, receiver, [message])
}

export function setPortMessageHandler(
  receiver: MessagePort,
  handler: ((event: MessageEvent) => void) | null,
): void {
  apply(nativePortOnmessageSet!, receiver, [handler])
}

/** The kick-armed words (`WORD_KICK_ARMED`, `WORD_REPLY_KICK_ARMED`, `WORD_WATCH_KICK_ARMED`,
 * the owner doorbell): armed while their owner waits to be kicked. */
export const KickFlag = objectFreeze({ DISARMED: 0, ARMED: 1 } as const)

export function postCoalescedPortKick(
  words: Int32Array,
  armedIndex: number,
  port?: MessagePort,
): void {
  if (
    !port ||
    atomicsCompareExchange(words, armedIndex, KickFlag.ARMED, KickFlag.DISARMED) !== KickFlag.ARMED
  )
    return
  try {
    postPortMessage(port, 0)
  } catch (error) {
    rethrowStackExhaustion(error)
    /* Port closed during teardown; owner retirement or lane loss rescans live lanes. */
  }
}

export function closePort(receiver: MessagePort): void {
  apply(nativePortClose!, receiver, [])
}

export const mathClz32 = Math.clz32
export const mathCeil = Math.ceil
export const mathFloor = Math.floor
export const mathAbs = Math.abs
export { min as mathMin, max as mathMax }
export const atomicsOr = Atomics.or
export type { WaitAsyncResult }
const nativeWaitAsync = pageWaits(
  (Atomics as unknown as { waitAsync: Parameters<typeof pageWaits>[0] }).waitAsync,
)
export const atomicsWaitAsync: (
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
) => WaitAsyncResult = nativeWaitAsync
export const hasAtomicsWaitAsync = typeof atomicsWaitAsync === "function"
export function tryAtomicsWaitAsync(
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
): WaitAsyncResult | null {
  return hasAtomicsWaitAsync ? atomicsWaitAsync(array, index, value, timeout) : null
}

export const Uint32ArrayConstructor = Uint32Array
export const objectCreate = Object.create
export const objectEntries = Object.entries
export const objectValues = Object.values
export const objectKeys = Object.keys
export const arrayFrom = Array.from
export const reflectGet = Reflect.get
export const reflectSet = Reflect.set
export const ProxyConstructor = Proxy
export const StringConstructor = String
const stringSliceMethod = String.prototype.slice
const stringIncludesMethod = String.prototype.includes
export function stringIncludes(value: string, search: string): boolean {
  return apply(stringIncludesMethod, value, [search])
}
const utf8Encoder = new TextEncoder()
const utf8Encode = TextEncoder.prototype.encode
export function encodeUtf8Text(value: string): Uint8Array {
  return apply(utf8Encode, utf8Encoder, [value])
}
const utf8EncodeInto = TextEncoder.prototype.encodeInto
const utf8Decoder = new TextDecoder()
const utf8DecodeMethod = TextDecoder.prototype.decode
export function stringSlice(value: string, start: number, end: number): string {
  return apply(stringSliceMethod, value, [start, end])
}
export function encodeUtf8Prefix(text: string, capacity: number): Uint8Array {
  const bytes = new Uint8ArrayConstructor(capacity)
  const result = apply(utf8EncodeInto, utf8Encoder, [text, bytes]) as ReturnType<
    TextEncoder["encodeInto"]
  >
  return new Uint8ArrayConstructor(typedArrayBuffer(bytes), 0, result.written)
}
export function decodeUtf8(bytes: Uint8Array): string {
  return apply(utf8DecodeMethod, utf8Decoder, [bytes])
}
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
/** Throws a TypeError on ill-formed UTF-8 instead of substituting U+FFFD. */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  return apply(utf8DecodeMethod, strictUtf8Decoder, [bytes])
}
const stringIsWellFormedMethod = (String.prototype as unknown as { isWellFormed(): boolean })
  .isWellFormed
/** False for a string holding a lone surrogate, which has no UTF-8 encoding. */
export function stringIsWellFormed(value: string): boolean {
  return apply(stringIsWellFormedMethod, value, noArguments)
}
export const arrayIsArray = Array.isArray

const prototype = objectGetPrototypeOf(Int32ArrayConstructor.prototype)
type TypedArray = Parameters<typeof typedArrayBuffer>[0]
const byteLengthGetter = descriptor(prototype, "byteLength")!.get!
const tagGetter = descriptor(prototype, Symbol.toStringTag)!.get!
const setMethod = prototype.set
const fillMethod = prototype.fill
export function typedArrayByteLength(view: TypedArray): number {
  return apply(byteLengthGetter, view, noArguments)
}
/** Whether `value` is a `Uint8Array` of any realm; an object that only looks like one is not. */
export function isUint8Array(value: unknown): value is Uint8Array {
  return apply(tagGetter, value, noArguments) === "Uint8Array"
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
/** A named step boundary in pipe code. A no-op in production; the pipe interleaving harness
 * (tests/fixtures/pipe-interleave.ts) replaces it to run another party at that point. */
export function pipePause(_point: string): void {}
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

const mapClearMethod = Map.prototype.clear
export function mapClear<K, V>(map: Map<K, V>): void {
  apply(mapClearMethod, map, noArguments)
}
export function isInt32Array(value: unknown): value is Int32Array {
  return apply(tagGetter, value, noArguments) === "Int32Array"
}
export function isUint32Array(value: unknown): value is Uint32Array {
  return apply(tagGetter, value, noArguments) === "Uint32Array"
}
export function isBigInt64Array(value: unknown): value is BigInt64Array {
  return apply(tagGetter, value, noArguments) === "BigInt64Array"
}

const bigintToStringMethod = BigInt.prototype.toString
export function bigintToString(value: bigint, radix = 10): string {
  return apply(bigintToStringMethod, value, [radix])
}

export const DataViewConstructor = DataView
// Importing the core is supported without cross-origin isolation. The captured
// constructor is unavailable there; only actual shared-state allocation needs it.
export const SharedArrayBufferConstructor = globalThis.SharedArrayBuffer
const construct = Reflect.construct
export function createGrowableSharedArrayBuffer(bytes: number, maximum: number): SharedArrayBuffer {
  const buffer: unknown = construct(SharedArrayBufferConstructor, [
    bytes,
    { __proto__: null, maxByteLength: maximum },
  ])
  if (!isSharedArrayBuffer(buffer)) throw new TypeError("native shared buffer construction failed")
  return buffer
}

const sharedPrototype = SharedArrayBufferConstructor?.prototype
const sharedLength = sharedPrototype && descriptor(sharedPrototype, "byteLength")!.get!
const sharedMaxLength = sharedPrototype && descriptor(sharedPrototype, "maxByteLength")?.get
const sharedGrowable = sharedPrototype && descriptor(sharedPrototype, "growable")?.get
const sharedGrow =
  sharedPrototype && (sharedPrototype as SharedArrayBuffer & { grow(length: number): void }).grow
export function sharedArrayBufferByteLength(buffer: SharedArrayBuffer): number {
  return apply(sharedLength!, buffer, noArguments)
}
export function sharedArrayBufferMaxByteLength(buffer: SharedArrayBuffer): number {
  return apply(sharedMaxLength!, buffer, noArguments)
}
export function sharedArrayBufferGrowable(buffer: SharedArrayBuffer): boolean {
  return sharedGrowable ? Boolean(apply(sharedGrowable, buffer, noArguments)) : false
}
export function sharedArrayBufferGrow(buffer: SharedArrayBuffer, length: number): void {
  apply(sharedGrow!, buffer, [length])
}

const getUint32 = DataView.prototype.getUint32
const setUint32 = DataView.prototype.setUint32
const getInt32 = DataView.prototype.getInt32
const setInt32 = DataView.prototype.setInt32
const getBigUint64 = DataView.prototype.getBigUint64
const setBigUint64 = DataView.prototype.setBigUint64
const getBigInt64 = DataView.prototype.getBigInt64
const setBigInt64 = DataView.prototype.setBigInt64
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
export function dataViewGetInt32(view: DataView, offset: number, littleEndian = false): number {
  return apply(getInt32, view, [offset, littleEndian])
}
export function dataViewSetInt32(
  view: DataView,
  offset: number,
  value: number,
  littleEndian = false,
): void {
  apply(setInt32, view, [offset, value, littleEndian])
}
export function dataViewGetBigInt64(view: DataView, offset: number, littleEndian = false): bigint {
  return apply(getBigInt64, view, [offset, littleEndian])
}
export function dataViewSetBigInt64(
  view: DataView,
  offset: number,
  value: bigint,
  littleEndian = false,
): void {
  apply(setBigInt64, view, [offset, value, littleEndian])
}
const getFloat64 = DataView.prototype.getFloat64
const setFloat64 = DataView.prototype.setFloat64
export function dataViewGetFloat64(view: DataView, offset: number, littleEndian = false): number {
  return apply(getFloat64, view, [offset, littleEndian])
}
export function dataViewSetFloat64(
  view: DataView,
  offset: number,
  value: number,
  littleEndian = false,
): void {
  apply(setFloat64, view, [offset, value, littleEndian])
}
export function dataViewGetBigUint64(view: DataView, offset: number, littleEndian = false): bigint {
  return apply(getBigUint64, view, [offset, littleEndian])
}
export function dataViewSetBigUint64(
  view: DataView,
  offset: number,
  value: bigint,
  littleEndian = false,
): void {
  apply(setBigUint64, view, [offset, value, littleEndian])
}

const nativeCrypto = crypto
export const cryptoGetRandomValues = nativeCrypto.getRandomValues.bind(nativeCrypto)
// Core imports also work outside secure contexts, where UUID allocation is absent.
// Capture without binding; only identity allocation needs this capability.
const randomUUID = nativeCrypto.randomUUID
export function cryptoRandomUUID(): string {
  return apply(randomUUID, nativeCrypto, noArguments)
}
/** Host time in milliseconds. An executor may replace the global clock with a guest's. */
export const performanceNow = performance.now.bind(performance)
// Relay scheduling passes a closure over private pipe state to the native timer.
export const scheduleTimeout = globalThis.setTimeout.bind(globalThis)
export const cancelTimeout = globalThis.clearTimeout.bind(globalThis)
/** Only Node and Bun have it. */
export const scheduleImmediate = (
  globalThis as { setImmediate?: (callback: () => void) => unknown }
).setImmediate?.bind(globalThis)
export const scheduleInterval = globalThis.setInterval.bind(globalThis)
export const cancelInterval = globalThis.clearInterval.bind(globalThis)

export const SetConstructor = Set
const setHasMethod = Set.prototype.has,
  setAddMethod = Set.prototype.add
const setDeleteMethod = Set.prototype.delete,
  setForEachMethod = Set.prototype.forEach
export function setHas<T>(set: ReadonlySet<T>, value: T): boolean {
  return apply(setHasMethod, set, [value])
}
export function setAdd<T>(set: Set<T>, value: T): void {
  apply(setAddMethod, set, [value])
}
export function setDelete<T>(set: Set<T>, value: T): boolean {
  return apply(setDeleteMethod, set, [value])
}
export function setForEach<T>(set: ReadonlySet<T>, callback: (value: T) => void): void {
  apply(setForEachMethod, set, [callback])
}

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
export const ArrayBufferConstructor = ArrayBuffer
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
/** The native byte length of a genuine non-shared ArrayBuffer, or undefined for anything else. */
export function arrayBufferLength(value: unknown): number | undefined {
  try {
    return apply(arrayBufferByteLengthGetter, value, noArguments)
  } catch (error) {
    rethrowStackExhaustion(error)
    return undefined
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
/** All of a guest memory as it is now. Growth does not extend the view. */
export function wasmMemoryBytes(memory: WebAssembly.Memory): Uint8Array {
  // Another thread can grow the memory between two reads of its buffer, and the length of the new
  // buffer does not fit the old one.
  const buffer = wasmMemoryBuffer(memory)
  return new Uint8ArrayConstructor(buffer, 0, memoryBufferKind(buffer).byteLength(buffer))
}
/** A repeated {@link wasmMemoryByteLength} that asks only for what can have changed. */
export function wasmMemoryByteLengthReader(memory: WebAssembly.Memory): () => number {
  let buffer = wasmMemoryBuffer(memory)
  const kind = memoryBufferKind(buffer)
  let growsInPlace = kind.growsInPlace(buffer)
  let length = kind.byteLength(buffer)
  return () => {
    // A growable shared buffer has the current length, whichever thread grew the memory.
    if (kind.shared && growsInPlace) return kind.byteLength(buffer)
    const current = wasmMemoryBuffer(memory)
    // Growth replaces a fixed-length buffer, so the same one still has the same length.
    if (current === buffer) return growsInPlace ? kind.byteLength(buffer) : length
    buffer = current
    growsInPlace = kind.growsInPlace(current)
    return (length = kind.byteLength(current))
  }
}

// Build-tool consumers without DOM types have no declaration for the optional EH constructor.
const wasm: typeof WebAssembly & { Exception?: abstract new (...args: never[]) => object } =
  WebAssembly
export const WasmExceptionConstructor = wasm.Exception
export const WasmModuleConstructor = WebAssembly.Module
export const WasmInstanceConstructor = WebAssembly.Instance
export const wasmModuleImports = WebAssembly.Module.imports
const wasmModuleExportsMethod = WebAssembly.Module.exports
export function wasmModuleExports(module: WebAssembly.Module) {
  return apply(wasmModuleExportsMethod, WasmModuleConstructor, [module])
}
function prototypeGetter(target: object | null, name: string): (() => unknown) | undefined {
  for (let current = target; current; current = objectGetPrototypeOf(current)) {
    const found = descriptor(current, name)?.get
    if (found) return found
  }
  return undefined
}
const wasmInstanceExportsGetter = prototypeGetter(WebAssembly.Instance.prototype, "exports")
export function wasmInstanceExports(
  instance: WebAssembly.Instance,
): WebAssembly.Instance["exports"] {
  if (wasmInstanceExportsGetter && isInstance(instance, WasmInstanceConstructor)) {
    return apply(
      wasmInstanceExportsGetter,
      instance,
      noArguments,
    ) as WebAssembly.Instance["exports"]
  }
  return instance.exports
}
const wasmTableSetMethod = WebAssembly.Table.prototype.set
const wasmTableLengthGetter = prototypeGetter(WebAssembly.Table.prototype, "length")!
export function wasmTableSet(table: WebAssembly.Table, index: number, value: unknown): void {
  apply(wasmTableSetMethod, table, [index, value])
}
export function wasmTableLength(table: WebAssembly.Table): number {
  return apply(wasmTableLengthGetter, table, noArguments)
}

export const PromiseConstructor = Promise
const abortedGetter = descriptor(AbortSignal.prototype, "aborted")!.get!
const reasonGetter = descriptor(AbortSignal.prototype, "reason")!.get!
const messageEventDataGetter =
  typeof MessageEvent === "function" ? descriptor(MessageEvent.prototype, "data")?.get : undefined
const eventAdd = EventTarget.prototype.addEventListener
const eventRemove = EventTarget.prototype.removeEventListener
export function abortSignalAborted(signal: AbortSignal): boolean {
  return apply(abortedGetter, signal, noArguments)
}
export function abortSignalReason(signal: AbortSignal): unknown {
  return apply(reasonGetter, signal, noArguments)
}
export function messageEventData(event: MessageEvent): unknown {
  return messageEventDataGetter ? apply(messageEventDataGetter, event, noArguments) : undefined
}
export function listenAbort(signal: AbortSignal, listener: () => void): void {
  apply(eventAdd, signal, ["abort", listener])
}
export function unlistenAbort(signal: AbortSignal, listener: () => void): void {
  apply(eventRemove, signal, ["abort", listener])
}

const promiseThenMethod = Promise.prototype.then
export function observeRejectedPromise(promise: Promise<unknown>): void {
  // Both reactions are empty, so the derived promise always fulfills.
  void apply(promiseThenMethod, promise, [() => {}, () => {}])
}

export const atomicsWaitAsyncBigInt: (
  array: BigInt64Array,
  index: number,
  value: bigint,
  timeout?: number,
) => WaitAsyncResult = nativeWaitAsync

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

/** Deferred void promise built from the captured Promise constructor without live Promise.withResolvers. */
export function createDeferredVoid(): {
  readonly promise: Promise<void>
  readonly resolve: () => void
} {
  let resolve!: () => void
  const promise = new PromiseConstructor<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** Race two native promises without consulting live Promise.race or Promise.prototype.then. */
export function raceNativePromises<T>(a: Promise<T>, b: Promise<T>): Promise<T> {
  return new PromiseConstructor<T>((resolve, reject) => {
    let settled = false
    const onResolve = (value: T) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const onReject = (reason: unknown) => {
      if (settled) return
      settled = true
      reject(reason)
    }
    afterNativePromise(a, onResolve, onReject)
    afterNativePromise(b, onResolve, onReject)
  })
}
