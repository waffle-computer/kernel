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
  AbortController: NATIVE,
  AggregateError: NATIVE,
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
  Error: NATIVE,
  EventTarget: NATIVE,
  Float32Array: NATIVE,
  Float64Array: NATIVE,
  Headers: NATIVE,
  Infinity: NATIVE,
  Int16Array: NATIVE,
  Int32Array: NATIVE,
  Int8Array: NATIVE,
  JSON: NATIVE,
  Map: NATIVE,
  NaN: NATIVE,
  Number: NATIVE,
  Object: NATIVE,
  Promise: NATIVE,
  Proxy: NATIVE,
  RangeError: NATIVE,
  ReadableStream: NATIVE,
  Reflect: NATIVE,
  Response: NATIVE,
  Set: NATIVE,
  SharedArrayBuffer: NATIVE,
  String: NATIVE,
  Symbol: NATIVE,
  TextDecoder: NATIVE,
  TextEncoder: NATIVE,
  TransformStream: NATIVE,
  TypeError: NATIVE,
  Uint16Array: NATIVE,
  Uint32Array: NATIVE,
  Uint8Array: NATIVE,
  WeakMap: NATIVE,
  WeakSet: NATIVE,
  atob: NATIVE,
  queueMicrotask: NATIVE,
  undefined: NATIVE,

  AbortSignal: SIMULATED,
  Atomics: SIMULATED,
  Date: SIMULATED,
  Event: SIMULATED,
  FinalizationRegistry: SIMULATED,
  Function: SIMULATED,
  Math: SIMULATED,
  MessageChannel: SIMULATED,
  MessageEvent: SIMULATED,
  MessagePort: SIMULATED,
  URL: SIMULATED,
  WeakRef: SIMULATED,
  WebAssembly: SIMULATED,
  clearInterval: SIMULATED,
  clearTimeout: SIMULATED,
  console: SIMULATED,
  crypto: SIMULATED,
  globalThis: SIMULATED,
  navigator: SIMULATED,
  performance: SIMULATED,
  self: SIMULATED,
  setInterval: SIMULATED,
  setTimeout: SIMULATED,
  structuredClone: SIMULATED,

  BroadcastChannel: BROWSER,
  PageTransitionEvent: BROWSER,
  Worker: BROWSER,
  addEventListener: BROWSER,
  document: BROWSER,
  localStorage: BROWSER,
  onmessage: BROWSER,
  postMessage: BROWSER,
  removeEventListener: BROWSER,

  Bun: ABSENT,
  CSS: ABSENT,
  cancelAnimationFrame: ABSENT,
  fetch: ABSENT,
  // It would answer with this machine's time zone.
  Intl: ABSENT,
  location: ABSENT,
  matchMedia: ABSENT,
  process: ABSENT,
  requestAnimationFrame: ABSENT,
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
