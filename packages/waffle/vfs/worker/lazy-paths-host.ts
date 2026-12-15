import { Errno, VfsErrnoError } from "../errno.js"
import {
  matchesAnyLazyPrefix,
  normalizeLazyPath,
  normalizeLazyPrefix,
  type LazyPathMaterializer,
  type LazyPathRegistration,
  type LazyPathSpec,
} from "../transport/kernel-lazy-paths.js"
import { VfsError } from "../runtime-error.js"
import { LazyPathEventType, type LazyPathEvent, type PageAnswer } from "./protocol.js"

interface HostRegistration {
  readonly materialize: LazyPathMaterializer
  readonly paths: Set<string>
  readonly prefixes: Set<string>
}

interface ActiveMaterializeFlight {
  readonly key: string
  readonly registrationId: number
  readonly path: string
  readonly controller: AbortController
  readonly waiters: Set<number>
}

export interface LazyPathsHostTransport {
  register(registrationId: number, paths: readonly string[], prefixes?: readonly string[]): void
  markMaterialized(
    registrationId: number,
    paths?: readonly string[],
    prefixes?: readonly string[],
  ): void
  unregister(registrationId: number): void
  answer(request: number, answer: PageAnswer): void
}

function normalizePathList(paths: readonly string[] | undefined): readonly string[] | undefined {
  if (paths === undefined) return undefined
  return paths.map((raw) => normalizeLazyPath(raw))
}

function normalizePrefixList(
  prefixes: readonly string[] | undefined,
): readonly string[] | undefined {
  if (prefixes === undefined) return undefined
  return prefixes.map((raw) => normalizeLazyPrefix(raw))
}

function formatMaterializeError(error: unknown): Extract<PageAnswer, { readonly ok: false }> {
  const message = error instanceof Error ? error.message : String(error)
  const errno = error instanceof VfsErrnoError ? error.errno : undefined
  const vfsError = error instanceof VfsError ? { code: error.code, vfs: error.vfs } : undefined
  return { ok: false, error: { message, errno, vfsError } }
}

function flightKey(registrationId: number, path: string): string {
  return `${registrationId}\0${path}`
}

function matchesHostRegistration(registration: HostRegistration, path: string): boolean {
  return registration.paths.has(path) || matchesAnyLazyPrefix(registration.prefixes, path)
}

function removeMarkedFromRegistration(
  registration: HostRegistration,
  donePaths: readonly string[] | undefined,
  donePrefixes: readonly string[] | undefined,
): void {
  for (const path of donePaths ?? []) registration.paths.delete(path)
  for (const prefix of donePrefixes ?? []) registration.prefixes.delete(prefix)
}

/**
 * Page-side coordinator for `runtime.filesystem.registerLazyPaths`.
 * Tracks consumer callbacks by registration id, deduplicates concurrent misses on the same
 * `(registrationId, path)` into a single in-flight callback, cancels that callback only when all
 * of its waiters cancel (so cancelling one waiter never cancels siblings), and aborts every
 * in-flight callback on `endParkedWaits()` without awaiting unresolved promises.
 */
export class LazyPathsHost {
  private readonly registrations = new Map<number, HostRegistration>()
  private readonly flights = new Map<string, ActiveMaterializeFlight>()
  private readonly requestToFlight = new Map<number, ActiveMaterializeFlight>()
  private nextRegistrationId = 1
  private ended = false

  constructor(private readonly transport: LazyPathsHostTransport) {}

  register(spec: LazyPathSpec, materialize: LazyPathMaterializer): LazyPathRegistration {
    if (typeof materialize !== "function") {
      throw new TypeError("Lazy path materializer must be a function")
    }
    if (!spec || !Array.isArray(spec.paths)) {
      throw new TypeError("Lazy path specification must provide a paths array")
    }
    if (spec.prefixes !== undefined && !Array.isArray(spec.prefixes)) {
      throw new TypeError("Lazy path prefixes must be an array when provided")
    }
    const paths = spec.paths.map((raw) => normalizeLazyPath(raw))
    const prefixes = normalizePrefixList(spec.prefixes)
    const registrationId = this.nextRegistrationId++
    const registration: HostRegistration = {
      materialize,
      paths: new Set(paths),
      prefixes: new Set(prefixes ?? []),
    }
    this.registrations.set(registrationId, registration)
    this.transport.register(registrationId, paths, prefixes)
    let disposed = false
    return {
      markMaterialized: (partial: Partial<LazyPathSpec>) => {
        const entry = this.registrations.get(registrationId)
        if (disposed || this.ended || !entry) return
        const donePaths = normalizePathList(partial.paths)
        const donePrefixes = normalizePrefixList(partial.prefixes)
        removeMarkedFromRegistration(entry, donePaths, donePrefixes)
        this.transport.markMaterialized(registrationId, donePaths, donePrefixes)
        this.settleMarkedFlights(registrationId, donePaths, donePrefixes)
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        this.disposeRegistration(registrationId)
      },
    }
  }

  handleEvent(event: LazyPathEvent): void {
    if (event.type === LazyPathEventType.CANCEL) {
      this.cancelRequest(event.request)
      return
    }
    if (this.ended) {
      this.transport.answer(event.request, {
        ok: false,
        error: { message: "Filesystem is disposed", errno: Errno.ECANCELED },
      })
      return
    }
    const registration = this.registrations.get(event.registrationId)
    if (!registration || !matchesHostRegistration(registration, event.path)) {
      this.transport.answer(event.request, { ok: true, value: undefined })
      return
    }
    const materialize = registration.materialize
    const key = flightKey(event.registrationId, event.path)
    const existing = this.flights.get(key)
    if (existing) {
      existing.waiters.add(event.request)
      this.requestToFlight.set(event.request, existing)
      return
    }
    const flight: ActiveMaterializeFlight = {
      key,
      registrationId: event.registrationId,
      path: event.path,
      controller: new AbortController(),
      waiters: new Set([event.request]),
    }
    this.flights.set(key, flight)
    this.requestToFlight.set(event.request, flight)
    this.invokeMaterializer(event.path, materialize, flight)
  }

  endParkedWaits(): void {
    this.ended = true
    const active = Array.from(this.flights.values())
    this.flights.clear()
    this.requestToFlight.clear()
    for (const flight of active) {
      flight.waiters.clear()
      flight.controller.abort(new DOMException("Filesystem disposed", "AbortError"))
    }
  }

  close(): void {
    this.endParkedWaits()
    this.registrations.clear()
  }

  private cancelRequest(requestId: number): void {
    const flight = this.requestToFlight.get(requestId)
    if (!flight) return
    this.requestToFlight.delete(requestId)
    flight.waiters.delete(requestId)
    if (flight.waiters.size > 0) return
    if (this.flights.get(flight.key) === flight) this.flights.delete(flight.key)
    flight.controller.abort(new DOMException("Lazy path materialization cancelled", "AbortError"))
  }

  private settleMarkedFlights(
    registrationId: number,
    donePaths: readonly string[] | undefined,
    donePrefixes: readonly string[] | undefined,
  ): void {
    const pathSet = donePaths && donePaths.length > 0 ? new Set(donePaths) : undefined
    const prefixes = donePrefixes && donePrefixes.length > 0 ? donePrefixes : undefined
    if (!pathSet && !prefixes) return
    for (const flight of Array.from(this.flights.values())) {
      if (flight.registrationId !== registrationId) continue
      const matchedPath = pathSet?.has(flight.path) === true
      const matchedPrefix = prefixes !== undefined && matchesAnyLazyPrefix(prefixes, flight.path)
      if (!matchedPath && !matchedPrefix) continue
      this.settleFlight(flight, { ok: true, value: undefined })
      flight.controller.abort(new DOMException("Lazy path marked materialized", "AbortError"))
    }
  }

  private disposeRegistration(registrationId: number): void {
    if (!this.registrations.delete(registrationId)) return
    for (const flight of Array.from(this.flights.values())) {
      if (flight.registrationId !== registrationId) continue
      this.flights.delete(flight.key)
      for (const reqId of flight.waiters) this.requestToFlight.delete(reqId)
      flight.waiters.clear()
      flight.controller.abort(new DOMException("Lazy path registration disposed", "AbortError"))
    }
    if (!this.ended) this.transport.unregister(registrationId)
  }

  private settleFlight(flight: ActiveMaterializeFlight, answer: PageAnswer): void {
    if (this.flights.get(flight.key) === flight) this.flights.delete(flight.key)
    const waiters = Array.from(flight.waiters)
    flight.waiters.clear()
    for (const reqId of waiters) {
      if (this.requestToFlight.get(reqId) === flight) this.requestToFlight.delete(reqId)
      this.transport.answer(reqId, answer)
    }
  }

  private invokeMaterializer(
    path: string,
    materialize: LazyPathMaterializer,
    flight: ActiveMaterializeFlight,
  ): void {
    let pending: Promise<void>
    try {
      pending = Promise.resolve(materialize(path, flight.controller.signal))
    } catch (error) {
      this.settleFlight(flight, formatMaterializeError(error))
      return
    }
    void pending.then(
      () => this.settleFlight(flight, { ok: true, value: undefined }),
      (error: unknown) => this.settleFlight(flight, formatMaterializeError(error)),
    )
  }
}
