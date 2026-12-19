import {
  WeakMapConstructor,
  weakMapSet,
  weakMapGet,
  objectCreate,
  objectGetPrototypeOf,
  reflectGet,
  reflectSet,
  reflectApply,
  ProxyConstructor,
  MapConstructor,
  mapHas,
  mapGet,
  mapSet,
  objectFreeze,
} from "../proc/intrinsics.ts"
import type { Stream } from "../core/descriptors.js"

type StreamMethod = {
  [Key in keyof Stream]-?: NonNullable<Stream[Key]> extends (...args: never[]) => unknown
    ? Key
    : never
}[keyof Stream]

/**
 * Which stream methods must pass the admission check before they run. It names every method of
 * `Stream`, so a new one does not compile before it is listed here.
 */
const GUARDS_ADMISSION: Readonly<Record<StreamMethod, boolean>> = objectFreeze({
  __proto__: null,
  read: true,
  readReady: true,
  tryRead: true,
  write: true,
  writeWhole: true,
  tryWrite: true,
  readiness: true,
  unreadBytes: true,
  recv: true,
  shutdown: true,
  accept: true,
  forProcess: true,
  // Cleanup, and calls that move no data.
  unwatchReadiness: false,
  hasLocalPending: false,
  registerWake: false,
  filetype: false,
  stat: false,
  acquireControllingTty: false,
  discardForkChild: false,
  close: false,
  withHandle: false,
  revoke: false,
})

function guardsAdmission(key: PropertyKey): boolean {
  return (GUARDS_ADMISSION as Readonly<Record<PropertyKey, boolean | undefined>>)[key] === true
}

function wrapStreamMethod(
  stream: Stream,
  key: PropertyKey,
  value: Function,
  checkActive: () => void,
  owned: ((stream: Stream) => void) | undefined,
) {
  if (key === "forProcess") {
    return (pid: number) => {
      checkActive()
      return guardedStream(reflectApply(value, stream, [pid]), checkActive, owned)
    }
  }
  if (guardsAdmission(key)) {
    return (...args: unknown[]) => {
      checkActive()
      return reflectApply(value, stream, args)
    }
  }
  return (...args: unknown[]) => reflectApply(value, stream, args)
}

const originals = new WeakMapConstructor<Stream, Stream>()
export function diagnosticStream(stream: Stream): Stream {
  return weakMapGet(originals, stream) ?? stream
}

/** Preserve endpoint prototypes, private receivers and optional immediate I/O while guarding
 * every admission operation. Cleanup remains available after logical death. */
export function guardedStream(
  stream: Stream,
  checkActive: () => void,
  owned?: (stream: Stream) => void,
): Stream {
  const methods = new MapConstructor<PropertyKey, unknown>()
  // Keep instanceof identity without proxying frozen own properties: wrapped methods must
  // differ from their originals, which a non-configurable target property would forbid.
  const target: Stream = objectCreate(objectGetPrototypeOf(stream))
  const handler: ProxyHandler<Stream> & { __proto__: null } = {
    __proto__: null,
    set(target, key, value, receiver) {
      if (key !== "fdflags") return reflectSet(target, key, value, receiver)
      checkActive()
      return reflectSet(stream, key, value, stream)
    },
    get(_target, key) {
      const value = reflectGet(stream, key, stream)
      if (typeof value !== "function") return value
      if (mapHas(methods, key)) return mapGet(methods, key)
      const method = wrapStreamMethod(stream, key, value, checkActive, owned)
      mapSet(methods, key, method)
      return method
    },
  }
  const guarded = new ProxyConstructor(target, handler)
  weakMapSet(originals, guarded, stream)
  owned?.(guarded)
  return guarded
}
