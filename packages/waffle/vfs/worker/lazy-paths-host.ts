import { pendingKey } from "../shared/pending.js"
import type { PendingHandler } from "../types.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  matchesAnyLazyPrefix,
  normalizeLazyPrefix,
  type LazyPathMaterializer,
  type LazyPathRegistration,
  type LazyPathSpec,
} from "../transport/kernel-lazy-paths.js"
import { VfsError, wireVfsError } from "../runtime-error.js"
import { LazyPathEventType, type LazyPathEvent, type PageAnswer } from "./protocol.js"

interface HostRegistration {
  readonly materialize: LazyPathMaterializer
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
  register(registrationId: number, prefixes: readonly string[]): void
  markMaterialized(registrationId: number, prefixes?: readonly string[]): void
  unregister(registrationId: number): void
  answer(request: number, answer: PageAnswer): void
}

const NO_HANDLER = {
  ok: false,
  error: { message: "Pending content unavailable", errno: Errno.EIO },
} as const

function formatMaterializeError(error: unknown): Extract<PageAnswer, { readonly ok: false }> {
  const message = error instanceof Error ? error.message : String(error)
  const errno = error instanceof VfsErrnoError ? error.errno : undefined
  const vfsError = error instanceof VfsError ? wireVfsError(error) : undefined
  return { ok: false, error: { message, errno, vfsError } }
}

function flightKey(registrationId: number, path: string): string {
  return `${registrationId}\0${path}`
}

/**
 * One page callback per file identity or unresolved name under a prefix. It stays live while
 * another caller still needs that file. The host cancels the callback only when all
 * of its waiters cancel (so cancelling one waiter never cancels siblings), and aborts every
 * in-flight callback on `endParkedWaits()` without awaiting unresolved promises.
 */
export class LazyPathsHost {
  private readonly registrations = new Map<number, HostRegistration>()
  private readonly flights = new Map<string, ActiveMaterializeFlight>()
  private readonly requestToFlight = new Map<number, ActiveMaterializeFlight>()
  private pending?: { readonly id: number; readonly handler: PendingHandler } | undefined
  private nextRegistrationId = 1
  private ended = false

  constructor(private readonly transport: LazyPathsHostTransport) {}

  servePending(handler: PendingHandler): { dispose(): void } {
    if (typeof handler !== "function") throw new TypeError("Expected a pending file handler")
    if (this.pending)
      throw new VfsErrnoError(Errno.EBUSY, "A pending file handler is already installed")
    const id = this.nextRegistrationId++
    this.pending = { id, handler }
    return {
      dispose: () => {
        if (this.pending?.id !== id) return
        this.pending = undefined
        this.cancelHandler(id)
      },
    }
  }

  private cancelHandler(id: number): void {
    for (const flight of Array.from(this.flights.values())) {
      if (flight.registrationId !== id) continue
      this.settleFlight(flight, NO_HANDLER)
      flight.controller.abort()
    }
  }

  register(spec: LazyPathSpec, materialize: LazyPathMaterializer): LazyPathRegistration {
    if (typeof materialize !== "function") {
      throw new TypeError("Lazy path materializer must be a function")
    }
    if (!Array.isArray(spec?.prefixes)) throw new TypeError("Expected directory prefixes")
    const prefixes = spec.prefixes.map(normalizeLazyPrefix)
    const registrationId = this.nextRegistrationId++
    const registration: HostRegistration = {
      materialize,
      prefixes: new Set(prefixes),
    }
    this.registrations.set(registrationId, registration)
    this.transport.register(registrationId, prefixes)
    let disposed = false
    return {
      markMaterialized: (partial: Partial<LazyPathSpec>) => {
        const entry = this.registrations.get(registrationId)
        if (disposed || this.ended || !entry) return
        const donePrefixes = partial.prefixes?.map(normalizeLazyPrefix)
        for (const prefix of donePrefixes ?? []) entry.prefixes.delete(prefix)
        this.transport.markMaterialized(registrationId, donePrefixes)
        this.settleMarkedFlights(registrationId, donePrefixes)
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        this.disposeRegistration(registrationId)
      },
    }
  }

  handleEvent(event: LazyPathEvent): void {
    if (event.type === LazyPathEventType.FILLED) {
      const flight =
        this.pending && this.flights.get(flightKey(this.pending.id, pendingKey(event.file)))
      if (flight) this.settleFlight(flight, { ok: true, value: undefined })
      return
    }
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
    if (event.type === LazyPathEventType.PENDING) {
      const registration = this.pending
      if (!registration) return this.transport.answer(event.request, NO_HANDLER)
      this.join(event.request, registration.id, pendingKey(event.file), (_, signal) =>
        registration.handler(event.file, signal),
      )
      return
    }
    const registration = this.registrations.get(event.registrationId)
    if (!registration || !matchesAnyLazyPrefix(registration.prefixes, event.path)) {
      this.transport.answer(event.request, { ok: true, value: undefined })
      return
    }
    this.join(event.request, event.registrationId, event.path, registration.materialize)
  }

  private join(
    request: number,
    registrationId: number,
    path: string,
    materialize: LazyPathMaterializer,
  ): void {
    const key = flightKey(registrationId, path)
    const existing = this.flights.get(key)
    if (existing) {
      existing.waiters.add(request)
      this.requestToFlight.set(request, existing)
      return
    }
    const flight: ActiveMaterializeFlight = {
      key,
      registrationId,
      path,
      controller: new AbortController(),
      waiters: new Set([request]),
    }
    this.flights.set(key, flight)
    this.requestToFlight.set(request, flight)
    this.invokeMaterializer(path, materialize, flight)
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
    this.pending = undefined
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
    donePrefixes: readonly string[] | undefined,
  ): void {
    if (!donePrefixes?.length) return
    for (const flight of Array.from(this.flights.values())) {
      if (flight.registrationId !== registrationId) continue
      if (!matchesAnyLazyPrefix(donePrefixes, flight.path)) continue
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
