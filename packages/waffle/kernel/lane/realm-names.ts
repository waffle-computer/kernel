/**
 * What a program's scripts may have from their Worker's realm. All other names are closed, so whatever a browser adds is closed
 * until somebody writes it down here. `tests/kernel/lane/realm-names.ts` says so when there is one.
 */
const words = (text: string): readonly string[] => text.trim().split(/\s+/)

/** The language itself, also what only some engines have yet. */
const LANGUAGE = words(`
  AggregateError Array ArrayBuffer AsyncDisposableStack AsyncIterator Atomics BigInt BigInt64Array BigUint64Array Boolean DataView
  Date DisposableStack Error EvalError FinalizationRegistry Float16Array Float32Array Float64Array Function Infinity Int16Array
  Int32Array Int8Array InternalError Intl Iterator JSON Map Math NaN Number Object Promise Proxy RangeError ReferenceError Reflect
  RegExp Set SharedArrayBuffer String SuppressedError Symbol SyntaxError Temporal TypeError URIError Uint16Array Uint32Array
  Uint8Array Uint8ClampedArray WeakMap WeakRef WeakSet WebAssembly decodeURI decodeURIComponent encodeURI encodeURIComponent
  escape eval globalThis isFinite isNaN parseFloat parseInt undefined unescape`)
/**
 * What every runtime offers, by the Minimum Common Web API (ECMA-429). They work on what they are given and lead nowhere else,
 * `URL` because `realm.ts` changes it. Missing on purpose are `fetch`, which has the page's origin and goes past the kernel's
 * network, `navigator`, which leads to the origin's locks and storage, and what belongs to the Worker instead of the program,
 * such as `reportError`.
 */
const COMMON = words(`
  AbortController AbortSignal Blob ByteLengthQueuingStrategy CompressionStream CountQueuingStrategy Crypto CryptoKey CustomEvent
  DOMException DecompressionStream ErrorEvent Event EventTarget File FormData Headers MessageChannel MessageEvent MessagePort
  Performance PromiseRejectionEvent ReadableByteStreamController ReadableStream ReadableStreamBYOBReader
  ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader Request Response SubtleCrypto
  TextDecoder TextDecoderStream TextEncoder TextEncoderStream TransformStream TransformStreamDefaultController URL URLPattern
  URLSearchParams WritableStream WritableStreamDefaultController WritableStreamDefaultWriter atob btoa clearInterval
  clearTimeout console crypto performance queueMicrotask self setInterval setTimeout structuredClone`)
/** Classes of what `performance` answers, and the garbage collector of a browser that a test has started with it. */
const MEASURING = words(`
  PerformanceEntry PerformanceMark PerformanceMeasure PerformanceObserver PerformanceObserverEntryList PerformanceResourceTiming
  PerformanceServerTiming gc`)

/** Two numbers of an old storage interface, which Chromium does not let go. */
const FIXED = words(`PERSISTENT TEMPORARY`)

export const MAY_STAY: ReadonlySet<string> = new Set(LANGUAGE.concat(COMMON, MEASURING, FIXED))
