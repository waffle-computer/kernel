/** Where a program's global comes from. */
export const GlobalSource = {
  /** The engine's own, with no clock, entropy or I/O of its own. */
  NATIVE: "native",
  /** Supplied by the world, one per actor. */
  SIMULATED: "simulated",
  /** Supplied by the browser the actor lives in, and `undefined` in a world without one. */
  BROWSER: "browser",
  /** Read by feature checks, and always `undefined`, as in a browser that lacks it. */
  ABSENT: "absent",
} as const
export type GlobalSource = (typeof GlobalSource)[keyof typeof GlobalSource]

const { NATIVE, SIMULATED, BROWSER, ABSENT } = GlobalSource

/**
 * Every global a simulated program may name. A program that names any other fails to build, and one
 * that reaches another through `globalThis` fails when it does. Decide what a new global means for a
 * replay before listing it: one that reads a clock, entropy or a device has to be simulated.
 */
export const GLOBALS = {
  // A run replaces what it does without a reason: see `engine-errors.ts`.
  AbortController: NATIVE,
  Array: NATIVE,
  ArrayBuffer: NATIVE,
  BigInt: NATIVE,
  BigInt64Array: NATIVE,
  BigUint64Array: NATIVE,
  Blob: NATIVE,
  Boolean: NATIVE,
  DOMException: NATIVE,
  DataView: NATIVE,
  DecompressionStream: NATIVE,
  EventTarget: NATIVE,
  Float64Array: NATIVE,
  Infinity: NATIVE,
  Int32Array: NATIVE,
  Int8Array: NATIVE,
  JSON: NATIVE,
  Map: NATIVE,
  Number: NATIVE,
  Object: NATIVE,
  Promise: NATIVE,
  Proxy: NATIVE,
  ReadableStream: NATIVE,
  Reflect: NATIVE,
  Response: NATIVE,
  Set: NATIVE,
  SharedArrayBuffer: NATIVE,
  String: NATIVE,
  Symbol: NATIVE,
  TextDecoder: NATIVE,
  TextEncoder: NATIVE,
  Uint16Array: NATIVE,
  Uint32Array: NATIVE,
  Uint8Array: NATIVE,
  WeakMap: NATIVE,
  WeakSet: NATIVE,
  decodeURIComponent: NATIVE,
  encodeURIComponent: NATIVE,
  queueMicrotask: NATIVE,
  undefined: NATIVE,

  AbortSignal: SIMULATED,
  // They read their stack at once: see `ErrorName`.
  AggregateError: SIMULATED,
  Atomics: SIMULATED,
  Date: SIMULATED,
  Error: SIMULATED,
  FinalizationRegistry: SIMULATED,
  Function: SIMULATED,
  Math: SIMULATED,
  MessageChannel: SIMULATED,
  MessageEvent: SIMULATED,
  MessagePort: SIMULATED,
  RangeError: SIMULATED,
  SyntaxError: SIMULATED,
  TypeError: SIMULATED,
  URL: SIMULATED,
  WeakRef: SIMULATED,
  WebAssembly: SIMULATED,
  atob: SIMULATED,
  clearInterval: SIMULATED,
  clearTimeout: SIMULATED,
  console: SIMULATED,
  crypto: SIMULATED,
  globalThis: SIMULATED,
  navigator: SIMULATED,
  performance: SIMULATED,
  reportError: SIMULATED,
  setInterval: SIMULATED,
  setTimeout: SIMULATED,
  structuredClone: SIMULATED,

  BroadcastChannel: BROWSER,
  PageTransitionEvent: BROWSER,
  addEventListener: BROWSER,
  document: BROWSER,
  indexedDB: BROWSER,
  localStorage: BROWSER,

  Bun: ABSENT,
  CSS: ABSENT,
  // It would answer with this machine's time zone.
  Intl: ABSENT,
  PerformanceObserver: ABSENT,
  Worker: ABSENT,
  // Whoever needs a file from a server fails.
  fetch: ABSENT,
  location: ABSENT,
  matchMedia: ABSENT,
  origin: ABSENT,
  process: ABSENT,
  setImmediate: ABSENT,
} as const satisfies Record<string, GlobalSource>

export type GlobalName = keyof typeof GLOBALS
type NameFrom<Source extends GlobalSource> = {
  [Name in GlobalName]: (typeof GLOBALS)[Name] extends Source ? Name : never
}[GlobalName]
export type SimulatedName = NameFrom<typeof SIMULATED>
export type BrowserName = NameFrom<typeof BROWSER>

export function isListed(name: PropertyKey): name is GlobalName {
  return Object.hasOwn(GLOBALS, name)
}

/** A program used a global the allowlist does not name. */
export class UnlistedGlobalError extends Error {
  override readonly name = "UnlistedGlobalError"

  constructor(readonly names: readonly string[]) {
    super(`Not on the simulator's allowlist: ${names.join(", ")}`)
  }
}
