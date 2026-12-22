import type { Ticket } from "../../../memory/reservations.js"
import type { ResolvedExecutable } from "../../../proc/registry.js"
import type { ReplacementReservation } from "../../../proc/supervisor/helpers.js"
import type { PreloadedProgram } from "../../../proc/supervisor/kept-images.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import type { WorkerProcessBroker } from "../../../proc/worker-broker.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { refuseUntil } from "../../../programs/preview1.js"
import type { BrowserProcessBrokerOptions } from "../contracts.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import type { InPlaceExecCandidate, WorkerAdmissions } from "../worker-plan.js"
import type { ReadyWorkerPool } from "../worker-pool.js"
import { PreloadedImage } from "./preloaded-image.js"

/** What the image owner decides about an exec before its program is charged. */
export interface ExecPlanner {
  plan(
    pid: number,
    resolved: ResolvedExecutable,
    transport: WorkerProcessTransport,
  ): InPlaceExecCandidate | undefined
  /** The page code that an image of `module` needs, while it has not loaded. */
  loading(module: WebAssembly.Module): Promise<void> | undefined
  /**
   * Keeps the running notification relay, if there is one, until the result is called. The result
   * rejects if the relay had to stop and the browser refused.
   */
  holdRelay(): (() => Promise<void>) | undefined
}

/** What an `exec` holds for its new program while the old one can still carry on. */
export class ExecReservations {
  constructor(
    private readonly admissions: WorkerAdmissions,
    private readonly options: Pick<BrowserProcessBrokerOptions, "preview1Worker">,
    private readonly owners: {
      readonly transport: WorkerProcessBroker
      readonly workers: ReadyWorkerPool
    },
    private readonly host: { suspended(): boolean; report(error: unknown): void },
    private readonly planner?: ExecPlanner,
  ) {}

  /**
   * The default launcher has a complete plan at resolution. Eligible single-threaded private-memory
   * execs admit plan + attach headroom for in-place Worker reuse; all other execs preload in a
   * fresh Worker. The successor transport claims this admission once, or the replacement releases
   * it on every aborted path. The page's running notification relay stays until the release, so
   * the new program needs no Worker slot for another one.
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
    const relay = this.planner?.holdRelay()
    const releaseRelay = () => relay?.().catch((error) => this.host.report(error))
    try {
      const { preloaded, release } = this.admit(pid, executable, resolved, kept, transport)
      return {
        preloaded,
        release: async () => {
          const relayReleased = releaseRelay()
          await release()
          await relayReleased
        },
      }
    } catch (error) {
      void releaseRelay()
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
    const loading = this.planner?.loading(module)
    if (loading) throw refuseUntil(loading, "Waiting for the program's page code")
    const laneId = filesystemIdentity(transport).laneId
    const keptImage = kept instanceof PreloadedImage ? kept : undefined
    if (!keptImage) {
      const candidate = this.planner?.plan(pid, resolved, transport)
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
