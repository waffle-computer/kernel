import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.js"
import type { PipeSharedHandle } from "../../proc/pipes.js"
import type { FifoPipe, FifoPipes } from "../kernel/fifo.js"
import type { PipeRing } from "../../core/filesystem.js"
import { memoizeLoad } from "../../core/control/memoize-load.js"
import {
  HeldEndpointKind,
  type EndpointHoldHooks,
  type EndpointRetirement,
  type HeldPipeRing,
} from "../kernel/endpoint-holds.js"
import type { PipeRingRelay, PipeRingSource } from "./pipe-ring-relay.js"
import type { PageRequests } from "./page-request.js"
import {
  PipeRingEventType,
  TerminalEventType,
  type KernelEventSink,
  type ServedPipe,
} from "./protocol.js"

/** The process a pipe end's reference ends with; none for a terminal or the kernel's own reference. */
function referencePid(retirement: EndpointRetirement): number | undefined {
  if (retirement.kind === HeldEndpointKind.TERMINAL) return undefined
  const { pid } = retirement.ring
  return pid === KERNEL_FIFO_HOLDER_PID ? undefined : pid
}

/**
 * The fs kernel's endpoint holds. Once the page serves the kernel's endpoint requests, lanes hand
 * the kernel the rings of the pipe ends and the holds of the terminal endpoints they install. The
 * relay that moves pipe bytes for another realm and releases retired ring references is loaded on
 * its first use, and maps each pipe from the page only while it needs it. A retired terminal's
 * hold goes back through the page to the process owner that keeps it.
 */
export class KernelEndpointHolds implements EndpointHoldHooks {
  private served = false
  private loaded: PipeRingRelay | undefined

  constructor(
    private readonly emit: () => KernelEventSink | undefined,
    private readonly active: () => boolean,
    private readonly page: PageRequests,
    private readonly importRelay: () => Promise<typeof import("./pipe-ring-relay.js")> = () =>
      import("./pipe-ring-relay.js"),
  ) {}

  /** The page serves the kernel's endpoint requests from now. */
  serve(): void {
    this.served = true
  }

  holdsEndpoints(): boolean {
    return this.served && this.active()
  }

  retire(retirement: EndpointRetirement): Promise<void> {
    const release =
      retirement.kind === HeldEndpointKind.TERMINAL
        ? retirement.unpinned.then(() => {
            const { endpointId, installer } = retirement
            this.emit()?.({ type: TerminalEventType.RELEASED, endpointId, installer })
          })
        : this.server().then((relay) => relay.retire(retirement))
    // Ordinary closes report faults asynchronously. Staged rollback also needs the rejection.
    void release.catch((error: unknown) => this.fault(error, referencePid(retirement)))
    return release
  }

  ended(holdId: bigint): void {
    this.loaded?.ended(holdId)
  }

  /** A spawn child's or exec successor's own reference, reserved through the pipe relay. */
  async inherit(
    source: HeldPipeRing,
    pid: number,
    holdId: bigint,
  ): Promise<Omit<PipeRing, "directoryWake"> | undefined> {
    const relay = await this.server()
    const { ring, installer, direction } = source
    return relay.reserve({ ring, installer, direction }, pid, holdId)
  }

  /** Where FIFO pipes come from, once the page serves its pipes. */
  fifoPipes(): FifoPipes | undefined {
    return this.holdsEndpoints() ? this.fifos : undefined
  }

  private readonly fifos: FifoPipes = {
    create: (opener, user) => this.createFifo(opener, user),
    releaseHeld: async (user, reservation, unpinned) =>
      (await this.server()).releaseHeld(user, reservation, unpinned),
    ended: (user) => this.ended(user),
    fault: (error) => this.fault(error),
  }

  /**
   * A new FIFO pipe from the page, mapped for `user` alone. The relay loads first, so a pipe the
   * page made and charged is always adopted, and ending `user` returns it.
   */
  private async createFifo(opener: number, user: bigint): Promise<FifoPipe | undefined> {
    const relay = await this.server()
    const handle = await this.page.ask<PipeSharedHandle>((request) => ({
      type: PipeRingEventType.CREATE,
      opener,
      request,
    }))
    return handle && relay.adoptFifo(handle, user)
  }

  /** The pipe relay, loaded on first use. */
  readonly server = memoizeLoad(async (): Promise<PipeRingRelay> => {
    const { PipeRingRelay } = await this.importRelay()
    this.loaded = new PipeRingRelay(this.source())
    return this.loaded
  })

  /** A release that cannot happen leaks a ring reference or a terminal hold: the page reports it. */
  private fault(error: unknown, pid?: number): void {
    const message = error instanceof Error ? error.message : String(error)
    this.emit()?.({ type: PipeRingEventType.FAULT, message, pid })
  }

  private source(): PipeRingSource {
    return {
      map: (pipeId, installer) => this.request(pipeId, installer),
      release: (reservation, installer) =>
        this.page.askOrThrow<true>((request) => ({
          type: PipeRingEventType.RELEASE_END,
          reservation,
          installer,
          request,
        })),
      unmap: (pipeId, recipients) =>
        this.emit()?.({ type: PipeRingEventType.RELEASED, pipeId, recipients }),
    }
  }

  private request(pipeId: string, installer: number): Promise<ServedPipe | undefined> {
    return this.page.askOrThrow<ServedPipe>((request) => ({
      type: PipeRingEventType.REQUEST,
      pipeId,
      installer,
      request,
    }))
  }
}
