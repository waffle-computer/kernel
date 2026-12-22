import type { RestorePayload } from "../../../proc/owner/service-messages.js"
import type { ResolvedExecutable } from "../../../proc/registry.js"
import { ProcessErrno, ProcessError, type ProcessContext } from "../../../proc/types.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { refuseUntil } from "../../../programs/preview1.js"
import { sharedMemoryModuleDeclaration } from "../../../memory/declarations.js"
import type { RuntimeChild } from "../image-records.js"
import {
  inPlaceAttachShapes,
  supportsContinuation,
  type MainImageLauncher,
} from "../threads/main-launch.js"
import type { WorkerAdmissions } from "../worker-plan.js"
import type { BrowserProcessBrokerOptions, WorkerLaunchOptions } from "../contracts.js"
import type { SocketLaneManager } from "../socket-lanes.js"
import { canSleepLaunch, participates } from "../threads/sleep-control.js"
import type { MainImageRequest } from "./admission-reservation.js"
import type { SleepComponent } from "./component.js"

export class MainLaunchPlan {
  constructor(
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      "registry" | "processesPrivate" | "activateSocketRouter"
    >,
    private readonly admissions: WorkerAdmissions,
    private readonly children: ReadonlyMap<number, RuntimeChild>,
    private readonly sockets: SocketLaneManager,
    private readonly main: MainImageLauncher,
    private readonly sleep: Pick<SleepComponent, "ready" | "load">,
  ) {}

  private parent(key: number) {
    for (const child of this.children.values()) if (child.ownerImage === key) return child
  }

  beforeSpawn(
    transport: WorkerProcessTransport,
    payload: RestorePayload,
    restore: boolean,
    prepared?: ResolvedExecutable,
  ) {
    if (!this.options.processesPrivate?.()) return
    const executable = payload.request.executable
    if (prepared && (!prepared.module || !prepared.execution?.preview1)) return
    let module = prepared?.module
    if (restore) {
      const parent = this.parent(payload.sourceImage)
      if (!parent || parent.sharedGuest) return
      module = parent.context.module
    }
    if (!this.admissions.active && !(module && participates(module))) return
    if (!module && !this.options.registry.mayLaunchBuiltinPreview1(executable, transport.cwd))
      return
    if (module && sharedMemoryModuleDeclaration(module)) return
    return this.reserve(transport, executable, module, restore, false)
  }

  /**
   * An ordinary spawn learns its program only after its lane attached, so one that can sleep may
   * arrive here with no reservation. Refuses that launch, and its room is a held reservation. That
   * reservation is for a private memory, so a program that declares a shared one goes straight on.
   */
  beforeLaunch(
    transport: WorkerProcessTransport,
    context: ProcessContext,
    options: WorkerLaunchOptions,
  ): void {
    if (!this.options.processesPrivate?.() || this.admissions.holds(transport)) return
    if (!supportsContinuation(options, false, context) || !canSleepLaunch(options)) return
    if (sharedMemoryModuleDeclaration(context.module)) return
    throw refuseUntil(this.holdImage(transport, context), "Waiting for an image reservation")
  }

  /** An exec asks before it commits, since a load that fails must leave the caller running. */
  loading(module: WebAssembly.Module): Promise<void> | undefined {
    if (this.sleep.ready || !this.options.processesPrivate?.() || !participates(module)) return
    return this.sleep.load()
  }

  private async holdImage(
    transport: WorkerProcessTransport,
    context: ProcessContext,
  ): Promise<void> {
    const exited = new AbortController()
    const unregister = context.registerRevocation(() =>
      exited.abort(
        new ProcessError(ProcessErrno.SRCH, "process exited while waiting for its memory"),
      ),
    )
    try {
      await this.admit(transport, context.request.executable, context.module, {
        laneAttached: true,
        signal: exited.signal,
      })
    } finally {
      unregister()
    }
  }

  reserve(
    transport: WorkerProcessTransport,
    executable: string,
    module: WebAssembly.Module | undefined,
    restore: boolean,
    wake: boolean,
    signal?: AbortSignal,
  ) {
    return this.admit(transport, executable, module, { restore, wake, signal })
  }

  private async admit(
    transport: WorkerProcessTransport,
    executable: string,
    module: WebAssembly.Module | undefined,
    purpose: Pick<MainImageRequest, "restore" | "wake" | "laneAttached" | "signal">,
  ) {
    if (!this.sleep.ready) await this.sleep.load(purpose.signal)
    // A last writer can sleep while this plan waits. Count the possible new order word.
    const attachShapes = inPlaceAttachShapes({
      hasOwner: true,
      hasTerminalBudget: false,
      needsNotifications: true,
      needsSocketLane: module
        ? this.sockets.needsLane(module, transport)
        : Boolean(this.options.activateSocketRouter),
    })
    return this.admissions.admitBeforeAttach(transport, executable, {
      ...purpose,
      module,
      attachShapes,
      sleepControl: !module || participates(module),
      companion: module && this.main.planCompanion(module),
    })
  }
}
