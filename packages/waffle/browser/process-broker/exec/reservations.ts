import type { Ticket } from "../../../memory/reservations.js"
import type { ResolvedExecutable } from "../../../proc/registry.js"
import type { ReplacementReservation } from "../../../proc/supervisor/helpers.js"
import type { PreloadedProgram } from "../../../proc/supervisor/kept-images.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import type { WorkerProcessBroker } from "../../../proc/worker-broker.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { holdNotificationRelay } from "../../notification-relay.js"
import type { BrowserProcessBrokerOptions } from "../contracts.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import type { InPlaceExecCandidate, WorkerAdmissions } from "../worker-plan.js"
import type { ReadyWorkerPool } from "../worker-pool.js"
import { PreloadedImage } from "./preloaded-image.js"

export interface InPlaceExecPlanner {
  plan(
    pid: number,
    resolved: ResolvedExecutable,
    transport: WorkerProcessTransport,
  ): InPlaceExecCandidate | undefined
}

/** What an `exec` holds for its new program while the old one can still carry on. */
export class ExecReservations {
  constructor(
    private readonly admissions: WorkerAdmissions,
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      "preview1Worker" | "notificationWorker"
    >,
    private readonly owners: {
      readonly transport: WorkerProcessBroker
      readonly workers: ReadyWorkerPool
    },
    private readonly host: { suspended(): boolean; report(error: unknown): void },
    private readonly inPlace?: InPlaceExecPlanner,
  ) {}

  /**
   * The default launcher has a complete plan at resolution. Eligible single-threaded private-memory
   * execs admit plan + attach headroom for in-place Worker reuse; all other execs preload in a
   * fresh Worker. The successor transport claims this admission once, or the replacement releases
   * it on every aborted path. The page's notification relay stays until the release, so the new
   * program never needs a Worker slot for another one.
   */
  reserve(
    pid: number,
    executable: string,
    resolved: ResolvedExecutable,
    kept: PreloadedProgram | undefined,
  ): ReplacementReservation | undefined {
    if (resolved.kind !== "module" || !resolved.execution?.preview1) return
    const transport = this.owners.transport.execSuccessor(pid)
    if (!transport) throw new ProcessError(ProcessErrno.SRCH, "exec successor is gone")
    const releaseRelay = holdNotificationRelay(this.options.notificationWorker)
    try {
      const { preloaded, release } = this.admit(pid, executable, resolved, kept, transport)
      return {
        preloaded,
        release: () => {
          releaseRelay()
          return release()
        },
      }
    } catch (error) {
      releaseRelay()
      throw error
    }
  }

  private admit(
    pid: number,
    executable: string,
    resolved: Extract<ResolvedExecutable, { kind: "module" }>,
    kept: PreloadedProgram | undefined,
    transport: WorkerProcessTransport,
  ): ReplacementReservation {
    const { module } = resolved
    const laneId = filesystemIdentity(transport).laneId
    const keptImage = kept instanceof PreloadedImage ? kept : undefined
    if (!keptImage) {
      const candidate = this.inPlace?.plan(pid, resolved, transport)
      if (candidate)
        return this.admissions.reserveInPlace(transport, executable, laneId, module, candidate)
    }
    return this.admissions.reserve(transport, executable, laneId, module, keptImage, (ticket) =>
      this.preload(module, ticket),
    )
  }

  /** Nothing to preload with if the host has no source for the runtime's own program Worker. */
  private preload(module: WebAssembly.Module, ticket: Ticket): PreloadedImage | undefined {
    const source = this.options.preview1Worker?.()
    if (!source) return
    if (this.host.suspended()) throw new Error("Process broker is disposed")
    const target = this.owners.workers.takePrepared(source) ?? this.owners.workers.take(source)
    return new PreloadedImage(
      module,
      ticket,
      target,
      (error) => this.host.report(error),
      undefined,
      (abandoned) => this.owners.workers.stopUnassigned(abandoned),
    )
  }
}
