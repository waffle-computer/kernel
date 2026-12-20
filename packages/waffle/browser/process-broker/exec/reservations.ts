import type { Ticket } from "../../../memory/reservations.js"
import type { ResolvedExecutable } from "../../../proc/registry.js"
import type { ReplacementReservation } from "../../../proc/supervisor/helpers.js"
import type { PreloadedProgram } from "../../../proc/supervisor/kept-images.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import type { WorkerProcessBroker } from "../../../proc/worker-broker.js"
import type { BrowserProcessBrokerOptions } from "../contracts.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import type { WorkerAdmissions } from "../worker-plan.js"
import type { ReadyWorkerPool } from "../worker-pool.js"
import { PreloadedImage } from "./preloaded-image.js"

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
  ) {}

  /**
   * The default launcher has a complete plan at resolution. The successor transport claims this
   * admission once, or the replacement releases it on every aborted path.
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
    const { module } = resolved
    return this.admissions.reserve(
      transport,
      executable,
      filesystemIdentity(transport).laneId,
      module,
      kept instanceof PreloadedImage ? kept : undefined,
      (ticket) => this.preload(module, ticket),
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
